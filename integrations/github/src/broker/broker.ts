import { randomUUID } from "node:crypto";
import {
  deployWorkflowId,
  emptyCiState,
  newer,
  provesGreen,
  reconcileCiState,
  type CiReconciliation,
  type CiRun,
  type CiState,
  type CiTransition,
} from "./ci-state.ts";
import { deployNoticeKind } from "./deploy-summary.ts";
import {
  changeLines,
  compareCi,
  failedJobs,
  failureLogs,
  listCommitRuns,
  listRuns,
  reconcileCi,
  type CiChange,
  type CiFailure,
  type CiGithubClient,
  type CiRepository,
  type CiRun as ApiRun,
} from "./github.ts";
import { CiNotices, recordRed } from "./notices.ts";
import { discoverRoutes, type RepositoryRoute } from "./routes.ts";
import { BrokerStore, type BranchRecord, type BrokerState, type PendingCi } from "./store.ts";
import { advanceUnheard, cancelUnheard, clearReceiverAlarms, migratePending } from "./unheard.ts";
import {
  createBrokerSocket,
  runEventStream,
  type BrokerClient,
  type BrokerSocket,
  type GithubEvent,
} from "./transport.ts";

export interface BrokerOptions {
  client: CiGithubClient;
  roots: string[];
  workspace: string;
  stateFile: string;
  socketPath: string;
  url: string;
  token: string;
  signal: AbortSignal;
  /** Clock of the "CI finished" requests and of acknowledged local notices; tests move it. */
  now?: () => number;
}

const failures = new Set(["failure", "timed_out", "startup_failure"]);
// Full run lists cost several GitHub requests, and all agents share the rate limit.
const historyReadsPerConnection = 3;
const alarmProject = ":alarms";
const keyOf = (repo: CiRepository) => `${repo.owner}/${repo.name}`.toLowerCase();

/** An incomplete history cannot prove that all workflows are green. A reported red stays red:
 * the passing runs are stored, so the next failure is new, and a complete history still reports
 * the recovery. */
function withoutUnprovenGreen(previous: CiState, result: CiReconciliation): CiReconciliation {
  if (result.state.status !== "green") return result;
  const status = previous.status === "red" ? "red" : "unknown";
  return { state: { ...result.state, status }, transition: null };
}

interface DetailedRun {
  run: ApiRun;
  details: CiFailure[];
}

interface RunHistory {
  runs: DetailedRun[];
  complete: boolean;
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function normalRun(run: ApiRun, details: CiFailure[]): CiRun {
  return {
    workflowId: String(run.workflow_id),
    runId: run.id,
    runAttempt: run.run_attempt,
    createdAt: run.created_at,
    event: run.event,
    status: run.status,
    conclusion: run.conclusion,
    headSha: run.head_sha,
    jobs: details.map(({ job }) => ({ name: job.name, conclusion: job.conclusion })),
  };
}

function validRun(value: unknown): value is ApiRun {
  if (!object(value)) return false;
  return (
    Number.isSafeInteger(value.id) &&
    Number.isSafeInteger(value.run_attempt) &&
    Number.isSafeInteger(value.workflow_id) &&
    typeof value.created_at === "string" &&
    typeof value.head_sha === "string" &&
    typeof value.head_branch === "string" &&
    typeof value.event === "string" &&
    typeof value.status === "string" &&
    (typeof value.conclusion === "string" || value.conclusion === null) &&
    typeof value.html_url === "string"
  );
}

/** Whether the state keeps a run of a later commit than `head`, so `head` is a late arrival. A
 * head without a run among `runs`, such as one whose CI still runs, is the newest there is. */
function overtaken(head: string, runs: DetailedRun[], state: CiState): boolean {
  const own = runs.findLast(({ run }) => run.head_sha === head);
  if (!own) return false;
  const run = normalRun(own.run, own.details);
  return state.workflows.some(
    (kept) =>
      kept.workflowId !== String(deployWorkflowId) && kept.headSha !== head && newer(kept, run),
  );
}

function queuedDelivery(event: PendingCi, now = Date.now()): PendingCi {
  const created = event.createdAt;
  if (
    typeof created !== "number" ||
    !Number.isFinite(created) ||
    !Number.isFinite(new Date(created).getTime())
  ) {
    return { ...event, message: `[Queued notification; original time unknown]\n${event.message}` };
  }
  const elapsed = now - created;
  if (elapsed < 60_000) return event;
  const units: [number, string][] = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
  ];
  const [size, unit] = units.find(([size]) => elapsed >= size) ?? [60_000, "minute"];
  const count = Math.floor(elapsed / size);
  return {
    ...event,
    message: `[Queued ${count} ${unit}${count === 1 ? "" : "s"} ago, at ${new Date(created).toISOString()}]\n${event.message}`,
  };
}

function withPending(
  state: BrokerState,
  project: string,
  message: string,
  ci?: { kind: "red" | "green" | "skipped"; repository: string },
): PendingCi {
  if (ci?.kind === "green") cancelUnheard(state, project, ci.repository);
  const pending: PendingCi = {
    type: "ci",
    id: randomUUID(),
    project,
    message,
    createdAt: Date.now(),
    ...ci,
  };
  state.pending.push(pending);
  return pending;
}

// A sender repeats a notice until it gets an answer, so an acknowledged id is kept this long.
const LOCAL_ACK_KEEP_MS = 30 * 86_400_000;

const stillKept = (acknowledgedAt: number | undefined, now: number) =>
  acknowledgedAt !== undefined && now - acknowledgedAt < LOCAL_ACK_KEEP_MS;

/** Whether a local notice with this id waits for its manager or was acknowledged recently. */
function acceptedBefore(state: BrokerState, id: string, now: number): boolean {
  return state.pending.some((event) => event.id === id) || stillKept(state.localAcks?.[id], now);
}

function recordLocalAck(state: BrokerState, id: string, now: number): void {
  const kept = Object.entries(state.localAcks ?? {}).filter(([, at]) => stillKept(at, now));
  state.localAcks = Object.fromEntries([...kept, [id, now]]);
}

/** Runs one serialized broker: durable state and pending notifications commit before cursor advancement. */
export async function runBroker(options: BrokerOptions): Promise<void> {
  const store = new BrokerStore(options.stateFile);
  await store.load();
  if (migratePending(store.state)) await store.save(store.state);
  let socket: BrokerSocket;
  let queue = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = queue.then(fn);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const clone = () => structuredClone(store.state);
  const clock = options.now ?? Date.now;
  const routes = () => discoverRoutes(options.roots, options.workspace);
  let batchRoutes: Promise<RepositoryRoute[]> | undefined;
  const eventRoutes = () => (batchRoutes ??= routes());
  const commit = async (state: BrokerState, pending?: PendingCi) => {
    await store.save(state);
    if (pending) socket.sendCi(pending.project, pending);
  };
  const detailsFor = async (repo: CiRepository, run: ApiRun): Promise<CiFailure[]> =>
    failures.has(run.conclusion ?? "")
      ? failedJobs(options.client, repo, run.id, run.run_attempt, options.signal)
      : [];

  /** The commits since the last green head, or undefined when GitHub does not give them: the
   * notice is sent without them, because a throw here would reconnect the stream on every retry. */
  async function changesSinceGreen(
    route: RepositoryRoute,
    lastGreen: string,
    head: string,
  ): Promise<CiChange[] | undefined> {
    if (lastGreen === head) return [];
    try {
      return await compareCi(options.client, route, lastGreen, head, options.signal);
    } catch (error) {
      if (options.signal.aborted) throw error;
      console.warn(`CI broker comparison failed: ${route.owner}/${route.name}`, error);
      return undefined;
    }
  }

  async function message(
    route: RepositoryRoute,
    branch: BranchRecord,
    run: ApiRun,
    transition: CiTransition,
    details: CiFailure[],
  ): Promise<string> {
    const name = `${route.owner}/${route.name}`;
    const changes = branch.lastGreen
      ? await changesSinceGreen(route, branch.lastGreen, run.head_sha)
      : [];
    const lines = [
      `CI ${transition.kind === "red" ? "red" : "green again"}: ${name} ${branch.branch}`,
      `Head: ${run.head_sha}`,
      `Run: ${run.name ?? "workflow"} ${run.html_url}`,
    ];
    if (transition.kind === "red") {
      for (const { job, errors } of details.filter(
        ({ job }) => !job.name.toLowerCase().includes("non-blocking"),
      )) {
        lines.push(`Failed: job "${job.name}"`);
        for (const step of job.steps ?? [])
          if (failures.has(step.conclusion ?? "")) lines.push(`  Step: ${step.name}`);
        for (const error of errors) lines.push(`  ${error}`);
      }
      if (!details.length)
        for (const failure of transition.newFailures) lines.push(`Failed: ${failure.name}`);
    }
    if (!branch.lastGreen) lines.push("Last green is unknown:");
    else if (changes) lines.push(`Since last green (${branch.lastGreen}):`);
    else lines.push(`Since last green (${branch.lastGreen}): the changes could not be read`);
    lines.push(
      ...changeLines(
        changes ?? [],
        (pr) => `  PR #${pr.number}`,
        (commit) => `  Commit ${commit.sha} ${commit.commit.message.split("\n")[0]}`,
      ),
    );
    return lines.join("\n");
  }

  async function withDetails(repo: CiRepository, runs: ApiRun[]): Promise<DetailedRun[]> {
    const detailed: DetailedRun[] = [];
    for (const run of runs) detailed.push({ run, details: await detailsFor(repo, run) });
    return detailed;
  }

  /** The evidence that `sha` is green from its own runs on GitHub, together with the `known` ones
   * that the run list may not show yet. Undefined when they do not prove it or cannot be read.
   * `pushedAt` is absent for a commit without workflow runs, such as one only deployed. */
  async function proveGreen(
    route: RepositoryRoute,
    branchName: string,
    sha: string,
    known: DetailedRun[],
  ): Promise<{ pushedAt?: string } | undefined> {
    try {
      const listed = await listCommitRuns(options.client, route, branchName, sha, options.signal);
      if (listed.truncated) return undefined;
      const own = known.filter(({ run }) => run.head_sha === sha);
      const unseen = listed.runs.filter(
        (run) =>
          !own.some((item) => item.run.id === run.id && item.run.run_attempt >= run.run_attempt),
      );
      const runs = [...own, ...(await withDetails(route, unseen))];
      if (!provesGreen(runs.map(({ run, details }) => normalRun(run, details)))) return undefined;
      const [pushedAt] = runs
        .filter(({ run }) => run.workflow_id !== deployWorkflowId)
        .map(({ run }) => run.created_at)
        .sort();
      return { pushedAt };
    } catch (error) {
      if (options.signal.aborted) throw error;
      console.warn(`CI broker green check failed: ${route.owner}/${route.name} ${sha}`, error);
      return undefined;
    }
  }

  /** The only writer of `lastGreen`: it takes a commit that its own runs prove green, and never
   * one older than the commit it holds. Returns whether `sha` is the last green commit now. */
  async function advanceLastGreen(
    route: RepositoryRoute,
    branch: BranchRecord,
    sha: string,
    known: DetailedRun[],
  ): Promise<boolean> {
    if (sha === branch.lastGreen) return true;
    const proof = await proveGreen(route, branch.branch, sha, known);
    if (!proof) return false;
    const held = branch.lastGreenAt;
    if (held && !(proof.pushedAt && Date.parse(proof.pushedAt) >= Date.parse(held))) return false;
    branch.lastGreen = sha;
    branch.lastGreenAt = proof.pushedAt;
    return true;
  }

  /** While the branch is green, moves `lastGreen` to the newest proven commit among the latest
   * runs of its workflows: the newest one may still wait for another workflow. */
  async function recordGreen(
    route: RepositoryRoute,
    branch: BranchRecord,
    known: DetailedRun[],
  ): Promise<void> {
    if (branch.state.status !== "green") return;
    // A run older than the held commit cannot replace it, so its commit is not worth a request.
    const held = branch.lastGreenAt;
    const latest = branch.state.workflows
      .filter((run) => !held || Date.parse(run.createdAt) >= Date.parse(held))
      .toSorted((a, b) => (newer(a, b) ? -1 : 1));
    for (const sha of new Set(latest.map((run) => run.headSha)))
      if (await advanceLastGreen(route, branch, sha, known)) return;
  }

  async function applyRuns(
    state: BrokerState,
    route: RepositoryRoute,
    branchName: string,
    head: string,
    runs: DetailedRun[],
    complete: boolean,
    replaceSnapshot = false,
  ): Promise<PendingCi | undefined> {
    const key = keyOf(route);
    const old = state.branches[key];
    const branch: BranchRecord =
      old?.branch === branchName
        ? old
        : { branch: branchName, head, state: emptyCiState(), complete: false };
    const reconciled = reconcileCiState(
      branch.state,
      runs.map(({ run, details }) => normalRun(run, details)),
      replaceSnapshot && complete,
    );
    const result =
      complete || branch.complete ? reconciled : withoutUnprovenGreen(branch.state, reconciled);
    const transition = result.transition;
    // A run list and its webhooks arrive out of order, so a notice names only a run that the
    // state keeps. The run of an event comes after its history: the last match is the latest news.
    const kept = runs.filter(({ run }) =>
      result.state.workflows.some(
        (item) => item.runId === run.id && item.runAttempt === run.run_attempt,
      ),
    );
    const representative =
      kept.findLast((item) =>
        transition?.newFailures.some((f) => f.workflowId === String(item.run.workflow_id)),
      ) ??
      kept.at(-1) ??
      runs.at(-1);
    let pending: PendingCi | undefined;
    if (transition && representative)
      pending = withPending(
        state,
        route.project,
        await message(
          route,
          branch,
          representative.run,
          transition,
          transition.kind === "red"
            ? await failureLogs(options.client, route, representative.details, options.signal)
            : [],
        ),
        { kind: transition.kind, repository: keyOf(route) },
      );
    if (transition?.kind === "red" && representative)
      recordRed(state, keyOf(route), route.project, representative.run.head_sha);
    branch.state = result.state;
    if (!overtaken(head, runs, result.state)) branch.head = head;
    branch.complete ||= complete;
    await recordGreen(route, branch, runs);
    state.branches[key] = branch;
    return pending;
  }

  // Reads since the last reconciliation, which reads every bound repository anyway.
  const historyReads = new Map<string, number>();

  /** The run list of a repository that the last reconciliation did not complete, such as one
   * bound after it. A failed read is not an error: the event still applies on its own. */
  async function readHistory(route: RepositoryRoute, branchName: string): Promise<RunHistory> {
    const unread: RunHistory = { runs: [], complete: false };
    const key = keyOf(route);
    const reads = historyReads.get(key) ?? 0;
    if (reads >= historyReadsPerConnection) return unread;
    historyReads.set(key, reads + 1);
    const name = `${route.owner}/${route.name}`;
    try {
      const page = await listRuns(options.client, route, branchName, options.signal);
      const runs = await withDetails(route, page.runs);
      if (page.truncated) console.warn(`CI broker history incomplete: ${name}`);
      return { runs, complete: !page.truncated };
    } catch (error) {
      if (options.signal.aborted) throw error;
      console.warn(`CI broker history read failed: ${name}`, error);
      return unread;
    }
  }

  async function applyCompletedRun(
    state: BrokerState,
    route: RepositoryRoute,
    branchName: string,
    run: ApiRun,
  ): Promise<PendingCi | undefined> {
    const previous = state.branches[keyOf(route)];
    const known = previous?.branch === branchName && previous.complete;
    const completed = { run, details: await detailsFor(route, run) };
    if (known) return applyRuns(state, route, branchName, run.head_sha, [completed], true);
    const history = await readHistory(route, branchName);
    return applyRuns(
      state,
      route,
      branchName,
      run.head_sha,
      [...history.runs, completed],
      history.complete,
      true,
    );
  }

  async function reconcile(): Promise<void> {
    historyReads.clear();
    const currentRoutes = await routes();
    const snapshots = await reconcileCi(options.client, currentRoutes, options.signal);
    console.log(`CI broker reconciliation: one GraphQL query, ${snapshots.length} repositories`);
    const state = clone();
    const outgoing: PendingCi[] = [];
    for (const snapshot of snapshots) {
      const route = currentRoutes.find(
        (candidate) => keyOf(candidate) === keyOf(snapshot.repository),
      );
      if (!route) continue;
      const page = await listRuns(options.client, route, snapshot.branch, options.signal);
      const pending = await applyRuns(
        state,
        route,
        snapshot.branch,
        snapshot.head,
        await withDetails(route, page.runs),
        !page.truncated,
        true,
      );
      if (pending) outgoing.push(pending);
      if (page.truncated)
        console.warn(`CI broker reconciliation incomplete: ${route.owner}/${route.name}`);
    }
    await store.save(state);
    for (const pending of outgoing) socket.sendCi(pending.project, pending);
  }

  const ciNotices = new CiNotices({
    client: options.client,
    store,
    serial,
    signal: options.signal,
    deliver: (notice) => socket.sendSession(notice.session, notice),
    now: options.now,
  });

  socket = await createBrokerSocket({
    path: options.socketPath,
    onNotice: (input) => ciNotices.handle(input),
    onProjectNotice: ({ id, project, message }) =>
      serial(async () => {
        if (acceptedBefore(store.state, id, clock())) return;
        const state = clone();
        const pending: PendingCi = {
          type: "ci",
          id,
          project,
          message,
          createdAt: Date.now(),
          source: "local",
        };
        state.pending.push(pending);
        await commit(state, pending);
      }),
    onSubscribe: (client: BrokerClient, projects: string[], deploy: boolean, session?: string) =>
      serial(async () => {
        for (const event of store.state.pending)
          if (
            event.session === undefined
              ? projects.includes(event.project)
              : event.session === session
          )
            client.send(queuedDelivery(event));
        if (session) client.send({ type: "ci-notice-open", requests: ciNotices.open(session) });
        if (deploy)
          for (const event of store.state.deploys ?? []) client.send({ type: "deploy", ...event });
      }),
    onDeployResult: (client, seq, message, alarm, status) =>
      serial(async () => {
        const event = store.state.deploys?.find((item) => item.seq === seq);
        if (event) {
          const state = clone();
          state.deploys = state.deploys?.filter((item) => item.seq !== seq);
          const route =
            message === undefined
              ? undefined
              : (await routes()).find((item) => keyOf(item) === event.repository.toLowerCase());
          const pending =
            message === undefined
              ? undefined
              : withPending(
                  state,
                  route?.project ?? alarmProject,
                  message,
                  route
                    ? {
                        kind: deployNoticeKind(status),
                        repository: event.repository.toLowerCase(),
                      }
                    : undefined,
                );
          if (pending) pending.source = "deploy";
          const alarmPending =
            alarm === undefined ? undefined : withPending(state, alarmProject, alarm);
          if (alarmPending) alarmPending.source = "deploy";
          await commit(state, pending);
          if (alarmPending) socket.sendCi(alarmPending.project, alarmPending);
        }
        client.send({ type: "deploy-result-ack", seq });
      }),
    onAck: (_client: BrokerClient, id: string) =>
      serial(async () => {
        const state = clone();
        if (state.pending.some((event) => event.id === id && event.source === "local"))
          recordLocalAck(state, id, clock());
        state.pending = state.pending.filter((event) => event.id !== id);
        await store.save(state);
      }),
  });

  let checkingUnheard = false;
  const unheardTimer = setInterval(() => {
    void ciNotices.tick().catch((error: unknown) => console.error("CI notice check failed", error));
    if (checkingUnheard) return;
    checkingUnheard = true;
    void serial(async () => {
      const state = clone();
      const { changed, notices } = advanceUnheard(state, (project) =>
        socket.hasCiListener(project),
      );
      if (!changed) return;
      await store.save(state);
      for (const notice of notices) socket.sendCi(notice.project, notice);
    })
      .catch((error: unknown) => console.error("CI broker unheard-red check failed", error))
      .finally(() => {
        checkingUnheard = false;
      });
  }, 1000);
  unheardTimer.unref();

  const alarm = (back: boolean, error?: Error) =>
    void serial(async () => {
      const state = clone();
      if (back) clearReceiverAlarms(state);
      const pending = withPending(
        state,
        alarmProject,
        back
          ? `VPS receiver connected again at ${new Date().toISOString()}`
          : `VPS receiver unreachable at ${new Date().toISOString()}: ${error?.message ?? "no heartbeat"}`,
      );
      pending.alarmSource = "receiver";
      await commit(state, pending);
    }).catch((error: unknown) => console.error("CI broker alarm failed", error));

  try {
    await runEventStream({
      url: options.url,
      token: options.token,
      signal: options.signal,
      getLastSeq: () => store.state.seq,
      onConnected: (receiver) => {
        // Before reconciliation: its failure must not delay the notices.
        ciNotices.connected(receiver.allBranches);
        return serial(reconcile);
      },
      onReset: () => {
        batchRoutes = undefined;
        return serial(reconcile);
      },
      onDown: (error) => alarm(false, error),
      onRecovery: () => alarm(true),
      onBatch: () => {
        batchRoutes = undefined;
      },
      onEvent: (event: GithubEvent) =>
        serial(async () => {
          if (store.state.seq !== undefined && event.seq <= store.state.seq) return;
          const state = clone();
          const route =
            event.event === "workflow_run" || event.event === "receiver_deploy"
              ? (await eventRoutes()).find((item) => keyOf(item) === event.repository.toLowerCase())
              : undefined;
          let pending: PendingCi | undefined;
          const previousBranch = route
            ? JSON.stringify(store.state.branches[keyOf(route)])
            : undefined;
          if (
            route &&
            event.event === "workflow_run" &&
            object(event.payload) &&
            event.payload.action === "completed" &&
            validRun(event.payload.workflow_run)
          ) {
            const run = event.payload.workflow_run;
            if (
              run.head_branch === event.defaultBranch &&
              run.event === "push" &&
              run.status === "completed" &&
              (run.conclusion === "success" || failures.has(run.conclusion ?? ""))
            ) {
              pending = await applyCompletedRun(state, route, event.defaultBranch, run);
            }
          }
          if (
            route &&
            event.event === "receiver_deploy" &&
            object(event.payload) &&
            typeof event.payload.sha === "string" &&
            ["succeeded", "failed", "rolled_back"].includes(String(event.payload.status))
          ) {
            const payload = event.payload;
            const sha = payload.sha as string;
            const branch = state.branches[keyOf(route)] ?? {
              branch: event.defaultBranch,
              head: sha,
              state: emptyCiState(),
              complete: false,
            };
            const failed = payload.status !== "succeeded";
            const run: ApiRun = {
              id: event.seq,
              run_attempt: 1,
              workflow_id: deployWorkflowId,
              name: "Receiver deploy",
              head_sha: sha,
              head_branch: event.defaultBranch,
              event: "push",
              status: "completed",
              conclusion: failed ? "failure" : "success",
              created_at: event.receivedAt,
              updated_at: event.receivedAt,
              html_url: `https://github.com/${event.repository}/commit/${sha}`,
            };
            const details: CiFailure[] = failed
              ? [
                  {
                    job: {
                      id: 0,
                      name: "receiver deploy",
                      conclusion: "failure",
                      steps: [
                        {
                          name: typeof payload.phase === "string" ? payload.phase : "deploy",
                          conclusion: "failure",
                          number: 1,
                        },
                      ],
                    },
                    errors: typeof payload.error === "string" ? [payload.error] : [],
                  },
                ]
              : [];
            if (!branch.lastGreen && typeof payload.previousSha === "string") {
              // The replaced version had been deployed successfully; its CI must agree.
              const deployed = {
                ...run,
                id: 0,
                head_sha: payload.previousSha,
                conclusion: "success",
              };
              await advanceLastGreen(route, branch, payload.previousSha, [
                { run: deployed, details: [] },
              ]);
            }
            const reconciled = reconcileCiState(branch.state, [normalRun(run, details)]);
            const result = branch.complete
              ? reconciled
              : withoutUnprovenGreen(branch.state, reconciled);
            if (result.transition)
              pending = withPending(
                state,
                route.project,
                await message(route, branch, run, result.transition, details),
                { kind: result.transition.kind, repository: keyOf(route) },
              );
            branch.state = result.state;
            branch.head = sha;
            await recordGreen(route, branch, [{ run, details }]);
            state.branches[keyOf(route)] = branch;
          }
          if (
            event.event === "workflow_run" &&
            object(event.payload) &&
            event.payload.action === "completed"
          )
            ciNotices.recordRun(state, event.repository, event.payload.workflow_run);
          let deployEvent: GithubEvent | undefined;
          if (
            event.event === "push" &&
            object(event.payload) &&
            event.payload.ref === `refs/heads/${event.defaultBranch}` &&
            event.payload.deleted !== true
          ) {
            deployEvent = {
              ...event,
              payload: { before: event.payload.before, after: event.payload.after },
            };
            (state.deploys ??= []).push(deployEvent);
          }
          state.seq = event.seq;
          await commit(state, pending);
          const branch = route && state.branches[keyOf(route)];
          const changed = branch && JSON.stringify(branch) !== previousBranch;
          const details = [
            changed &&
              `repo=${event.repository} branch=${branch.branch} head=${branch.head} status=${branch.state.status}`,
            deployEvent &&
              object(deployEvent.payload) &&
              `deploy-queued repo=${event.repository} branch=${event.defaultBranch} ${String(deployEvent.payload.before)}→${String(deployEvent.payload.after)}`,
          ]
            .filter(Boolean)
            .join(" ");
          console.log(`CI broker event seq=${event.seq}${details ? ` ${details}` : ""}`);
          if (deployEvent) socket.sendDeploy({ type: "deploy", ...deployEvent });
          if (event.event === "push") socket.broadcastPush({ type: "push", ...event });
        }),
    });
  } finally {
    clearInterval(unheardTimer);
    await ciNotices.idle();
    await queue;
    await socket.close();
  }
}
