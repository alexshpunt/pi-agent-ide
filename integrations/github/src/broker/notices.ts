import { randomUUID } from "node:crypto";
import {
  failedJobs,
  isNonBlocking,
  repoPath,
  type CiGithubClient,
  type CiRepository,
} from "./github.ts";
import type { BrokerState, BrokerStore, PendingCi } from "./store.ts";

// A workflow_run chain or another follow-up run appears within seconds of the run before it.
const SETTLE_MS = 30_000;
// Runs are listed within seconds of a push; the margin rides out Actions delays, because a false
// "did not start" misleads.
const NO_RUN_MS = 10 * 60_000;
// Above the 24 hours a job may wait for a self-hosted runner, plus the time it runs.
const CAP_MS = 48 * 3_600_000;
// A session resumed later than this is rare, and the records must not grow without bound.
const KEEP_MS = 7 * 86_400_000;
// One failed read must not leave a request waiting for the 48 hour limit when no event comes. A
// due request gives up after these; the read owed after a reconnect repeats the last one.
const RETRY_MS = [30_000, 2 * 60_000, 10 * 60_000];
// The App gains or loses repositories rarely, and every agent shares the rate limit.
const REPOSITORIES_MS = 10 * 60_000;

const failed = new Set(["failure", "timed_out", "startup_failure", "action_required", "stale"]);

export type NoticeKind = "commit" | "pull" | "run";

export interface NoticeRun {
  id: number;
  attempt: number;
  name: string;
  branch: string;
  status: string;
  conclusion: string | null;
  url: string;
  updatedAt: string;
  headRepository?: string;
}

export interface NoticeRequest {
  session: string;
  projects: string[];
  /** `owner/name` as GitHub spells it. */
  repository: string;
  defaultBranch: string;
  kind: NoticeKind;
  /** Commit SHA, pull request number or run id. */
  ref: string;
  sha: string;
  requestedAt: number;
  runs: NoticeRun[];
  /** Set after a failed read of a due request. */
  retryAt?: number;
  retries?: number;
  /** A read owed since the stream connected, for webhooks that may be lost: kept until one
   * succeeds. */
  owed?: { since: number; at: number; failures: number };
  /** Set once the message exists; the request stays for a week to answer a repeat. */
  sentAt?: number;
}

export interface NoticeInput {
  action: "offers" | "request" | "status" | "cancel";
  session: string;
  projects: string[];
  repository: string;
  target: { kind: NoticeKind; ref: string };
}

export type NoticeReply =
  | { ok: false; error: string }
  | {
      ok: true;
      state?:
        | "requested"
        | "already-requested"
        | "already-delivered"
        | "finished"
        | "open"
        | "sent"
        | "none"
        | "cancelled";
      /** Whether the connected receiver sends the runs of every branch. */
      allBranches?: boolean;
      sha?: string;
      address?: string;
      runs?: NoticeRun[];
      noRunMinutes?: number;
    };

interface ApiNoticeRun {
  id: number;
  run_attempt: number;
  name?: string | null;
  head_sha: string;
  head_branch?: string | null;
  status: string;
  conclusion: string | null;
  updated_at: string;
  html_url: string;
  head_repository?: { full_name?: string } | null;
}

type Decision = "wait" | "finished" | "no-run" | "cap" | "unsupported";

/** A completed run of the stream, kept for a request that is still reading its run list. */
type Arrival = [repository: string, run: ApiNoticeRun];

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function apiRun(value: unknown): value is ApiNoticeRun {
  return (
    record(value) &&
    Number.isSafeInteger(value.id) &&
    Number.isSafeInteger(value.run_attempt) &&
    typeof value.head_sha === "string" &&
    typeof value.status === "string" &&
    typeof value.updated_at === "string" &&
    typeof value.html_url === "string" &&
    (value.conclusion === null || typeof value.conclusion === "string")
  );
}

function noticeRun(run: ApiNoticeRun): NoticeRun {
  return {
    id: run.id,
    attempt: run.run_attempt,
    name: run.name ?? "workflow",
    branch: run.head_branch ?? "",
    status: run.status,
    conclusion: run.conclusion,
    url: run.html_url,
    updatedAt: run.updated_at,
    ...(run.head_repository?.full_name ? { headRepository: run.head_repository.full_name } : {}),
  };
}

/** Events and run lists arrive out of order: the later attempt wins, then the completed one. */
function merge(known: NoticeRun[], seen: NoticeRun[]): NoticeRun[] {
  const runs = new Map(known.map((run) => [run.id, run]));
  for (const run of seen) {
    const old = runs.get(run.id);
    if (
      !old ||
      run.attempt > old.attempt ||
      (run.attempt === old.attempt && (old.status !== "completed" || run.status === "completed"))
    )
      runs.set(run.id, { ...old, ...run });
  }
  return [...runs.values()].sort((a, b) => a.id - b.id);
}

/** Take a run of the stream into the request that waits for it. */
function applyRun(request: NoticeRequest, repository: string, run: ApiNoticeRun): boolean {
  if (
    repositoryKey(request.repository) !== repositoryKey(repository) ||
    (request.kind === "run" ? request.ref !== String(run.id) : request.sha !== run.head_sha)
  )
    return false;
  request.runs = merge(request.runs, [noticeRun(run)]);
  return true;
}

const signature = (runs: NoticeRun[]) => runs.map((run) => `${run.id}:${run.attempt}`).join();
const unfinished = (runs: NoticeRun[]) => runs.filter((run) => run.status !== "completed");
const lastEnd = (runs: NoticeRun[]) =>
  Math.max(...runs.map((run) => Date.parse(run.updatedAt) || 0));
const repositoryKey = (repository: string) => repository.toLowerCase();
const redKey = (repository: string, project: string) => `${repositoryKey(repository)}\n${project}`;

function coordinates(repository: string): CiRepository {
  const [owner, name] = repository.split("/");
  return { owner, name };
}

export function noticeAddress(repository: string, kind: NoticeKind, ref: string): string {
  const collection = { commit: "commits", pull: "pulls", run: "actions/runs" }[kind];
  return `github://${repository}/${collection}/${ref}/ci-notice`;
}

const addressOf = (request: NoticeRequest) =>
  noticeAddress(request.repository, request.kind, request.ref);

function sameTarget(request: NoticeRequest, input: NoticeInput): boolean {
  return (
    request.session === input.session &&
    repositoryKey(request.repository) === repositoryKey(input.repository) &&
    request.kind === input.target.kind &&
    request.ref === input.target.ref
  );
}

/** Remember which commit a project was told is red. */
export function recordRed(
  state: BrokerState,
  repository: string,
  project: string,
  sha: string,
): void {
  (state.redNotices ??= {})[redKey(repository, project)] = sha;
}

export interface NoticesOptions {
  client: CiGithubClient;
  store: BrokerStore;
  serial<T>(fn: () => Promise<T>): Promise<T>;
  signal: AbortSignal;
  deliver(notice: PendingCi & { session: string }): void;
  now?: () => number;
}

/** One "CI finished" message per request. GitHub is read outside the event queue, one commit at a
 * time, so that a slow or failed read never holds the event stream. */
export class CiNotices {
  readonly #options: NoticesOptions;
  readonly #now: () => number;
  /** Unknown until the stream has connected once. */
  #allBranches: boolean | undefined;
  #work: Promise<void> = Promise.resolve();
  readonly #queued = new Set<string>();
  readonly #reading = new Set<Arrival[]>();
  #repositories: { until: number; defaults: Map<string, [string, string]> } | undefined;

  constructor(options: NoticesOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** The stream connected, possibly to another receiver: read what may have been lost. */
  connected(allBranches: boolean): void {
    this.#allBranches = allBranches;
    const since = this.#now();
    void this.#commit((draft) => {
      for (const request of draft.requests ?? [])
        if (request.sentAt === undefined) request.owed = { since, at: since, failures: 0 };
    }).catch((error: unknown) => console.error("CI notice reconnect check failed", error));
    for (const request of this.#open()) this.#enqueue(request);
  }

  /** Apply a completed run of the stream. The caller commits the state. */
  recordRun(state: BrokerState, repository: string, run: unknown): void {
    if (!apiRun(run)) return;
    for (const arrivals of this.#reading) arrivals.push([repository, run]);
    for (const request of state.requests ?? []) {
      if (request.sentAt !== undefined || !applyRun(request, repository, run)) continue;
      delete request.retryAt;
      delete request.retries;
    }
  }

  /** What a session still waits for: an open request, or a message it has not saved yet. */
  open(session: string): { address: string; sha: string; requestedAt: number }[] {
    const { requests = [], pending } = this.#options.store.state;
    const unsaved = new Set(
      pending.filter((notice) => notice.session === session).map((notice) => notice.address),
    );
    return requests
      .filter(
        (request) =>
          request.session === session &&
          (request.sentAt === undefined || unsaved.has(addressOf(request))),
      )
      .map((request) => ({
        address: addressOf(request),
        sha: request.sha,
        requestedAt: request.requestedAt,
      }));
  }

  /** Read for the requests whose time has come, and forget old records. */
  async tick(): Promise<void> {
    const now = this.#now();
    for (const request of this.#open()) if (this.#due(request) <= now) this.#enqueue(request);
    const old = (time: number | undefined) => time !== undefined && now - time > KEEP_MS;
    const { state } = this.#options.store;
    if (
      !state.requests?.some((request) => old(request.sentAt)) &&
      !state.pending.some((notice) => notice.session && old(notice.createdAt))
    )
      return;
    await this.#commit((draft) => {
      draft.requests = draft.requests?.filter((request) => !old(request.sentAt));
      draft.pending = draft.pending.filter((notice) => !(notice.session && old(notice.createdAt)));
    });
  }

  async handle(input: NoticeInput): Promise<NoticeReply> {
    if (input.action === "offers") return { ok: true, allBranches: this.#allBranches === true };
    if (input.action === "status") return this.#status(input);
    if (input.action === "cancel") return this.#cancel(input);
    try {
      return await this.#request(input);
    } catch (error) {
      if (this.#options.signal.aborted) throw error;
      console.warn(`CI notice request failed: ${input.repository}`, error);
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `GitHub could not be read: ${reason}. Nothing was requested.` };
    }
  }

  async idle(): Promise<void> {
    await this.#work;
  }

  #open(): NoticeRequest[] {
    return (this.#options.store.state.requests ?? []).filter((item) => item.sentAt === undefined);
  }

  async #commit<T>(change: (draft: BrokerState) => T): Promise<T> {
    return await this.#options.serial(async () => {
      const draft = structuredClone(this.#options.store.state);
      const result = change(draft);
      await this.#options.store.save(draft);
      return result;
    });
  }

  async #status(input: NoticeInput): Promise<NoticeReply> {
    const request = this.#options.store.state.requests?.find((item) => sameTarget(item, input));
    if (!request) return { ok: true, state: "none" };
    return {
      ok: true,
      state: request.sentAt === undefined ? "open" : "sent",
      sha: request.sha,
      address: addressOf(request),
      runs: request.runs,
    };
  }

  async #cancel(input: NoticeInput): Promise<NoticeReply> {
    return await this.#commit((draft): NoticeReply => {
      const request = draft.requests?.find((item) => sameTarget(item, input));
      if (!request) return { ok: true, state: "none" };
      const address = addressOf(request);
      const before = draft.pending.length;
      draft.pending = draft.pending.filter(
        (notice) => notice.session !== input.session || notice.address !== address,
      );
      const removed = request.sentAt === undefined || draft.pending.length !== before;
      draft.requests = draft.requests?.filter((item) => !sameTarget(item, input));
      return { ok: true, state: removed ? "cancelled" : "none", address };
    });
  }

  async #request(input: NoticeInput): Promise<NoticeReply> {
    // A run may complete after GitHub answered and before the request is stored.
    const arrivals: Arrival[] = [];
    this.#reading.add(arrivals);
    try {
      return await this.#register(input, arrivals);
    } finally {
      this.#reading.delete(arrivals);
    }
  }

  async #register(input: NoticeInput, arrivals: Arrival[]): Promise<NoticeReply> {
    const found = await this.#repository(input.repository);
    if (!found)
      return {
        ok: false,
        error: `The GitHub App installation does not include ${input.repository}, so no CI events arrive for it. Nothing was requested.`,
      };
    const [repository, defaultBranch] = found;
    const { kind, ref } = input.target;
    if (kind === "pull" && this.#allBranches !== true) return this.#unsupported("PR notices");
    let sha = ref;
    if (kind === "pull") {
      const pull = await this.#get<{ head: { sha: string } }>(
        `${repoPath(coordinates(repository))}/pulls/${ref}`,
      );
      sha = pull.head.sha;
    }
    const runs = await this.#runs(repository, kind, ref, sha);
    if (kind === "run") sha = runs.sha;
    const elsewhere = (run: NoticeRun) => run.branch !== defaultBranch;
    if (
      this.#allBranches !== true &&
      runs.list.length > 0 &&
      (runs.list.every(elsewhere) || unfinished(runs.list).some(elsewhere))
    )
      return this.#unsupported("Notices for another branch");

    const request: NoticeRequest = {
      session: input.session,
      projects: input.projects,
      repository,
      defaultBranch,
      kind,
      ref,
      sha,
      requestedAt: this.#now(),
      runs: runs.list,
    };
    const [state, stored] = await this.#commit(
      (draft): ["requested" | "already-requested" | "already-delivered", NoticeRequest] => {
        for (const [repository, run] of arrivals) applyRun(request, repository, run);
        const old = draft.requests?.find((item) => sameTarget(item, input));
        if (old && old.sha === sha) {
          if (old.sentAt === undefined) {
            old.runs = merge(old.runs, request.runs);
            old.projects = request.projects;
            return ["already-requested", old];
          }
          // Only a delivered result is final: after "did not start", the 48 hour limit or an
          // unreadable run list, a repeat asks again.
          const reported = old.runs.length > 0 && !unfinished(old.runs).length;
          if (reported && signature(old.runs) === signature(request.runs))
            return ["already-delivered", old];
        }
        draft.requests = [
          ...(draft.requests ?? []).filter((item) => !sameTarget(item, input)),
          request,
        ];
        return ["requested", request];
      },
    );
    const finished = stored.sentAt === undefined && this.#decide(stored) === "finished";
    if (finished) this.#enqueue(stored, stored.runs);
    return {
      ok: true,
      state: finished && state === "requested" ? "finished" : state,
      sha,
      address: addressOf(stored),
      runs: stored.runs,
      noRunMinutes: NO_RUN_MS / 60_000,
    };
  }

  #unsupported(what: string): NoticeReply {
    return {
      ok: false,
      error:
        this.#allBranches === undefined
          ? `${what} cannot be offered yet: the broker has not connected to the event receiver. Try again in a minute. Nothing was requested.`
          : `${what} need the new event receiver, which sends the runs of every branch. It is not deployed yet. Nothing was requested.`,
    };
  }

  async #get<T>(route: string): Promise<T> {
    const reply = await this.#options.client.rest<T>("GET", route, undefined, this.#options.signal);
    return reply.data;
  }

  /** The installation's repositories, as `[full name, default branch]` by lowercase name. */
  async #repository(repository: string): Promise<[string, string] | undefined> {
    const key = repositoryKey(repository);
    let cache = this.#repositories;
    if (!cache || cache.until <= this.#now()) {
      const defaults = new Map<string, [string, string]>();
      let route: string | undefined = "/installation/repositories?per_page=100";
      const seen = new Set<string>();
      while (route && !seen.has(route)) {
        seen.add(route);
        const page: {
          data: { repositories: { full_name: string; default_branch: string }[] };
          next?: string;
        } = await this.#options.client.rest("GET", route, undefined, this.#options.signal);
        for (const item of page.data.repositories)
          defaults.set(repositoryKey(item.full_name), [item.full_name, item.default_branch]);
        route = page.next;
      }
      cache = this.#repositories = { until: this.#now() + REPOSITORIES_MS, defaults };
    }
    return cache.defaults.get(key);
  }

  async #runs(
    repository: string,
    kind: NoticeKind,
    ref: string,
    sha: string,
  ): Promise<{ sha: string; list: NoticeRun[] }> {
    const base = `${repoPath(coordinates(repository))}/actions/runs`;
    if (kind === "run") {
      const run = await this.#get<ApiNoticeRun>(`${base}/${ref}`);
      return { sha: run.head_sha, list: [noticeRun(run)] };
    }
    const list: NoticeRun[] = [];
    let route: string | undefined = `${base}?head_sha=${sha}&per_page=100`;
    const seen = new Set<string>();
    while (route && !seen.has(route)) {
      seen.add(route);
      const page: { data: { workflow_runs: ApiNoticeRun[] }; next?: string } =
        await this.#options.client.rest("GET", route, undefined, this.#options.signal);
      list.push(...page.data.workflow_runs.map(noticeRun));
      route = page.next;
    }
    return { sha, list: merge([], list) };
  }

  #decide(request: NoticeRequest): Decision {
    const now = this.#now();
    const running = unfinished(request.runs);
    if (!request.runs.length) return now >= request.requestedAt + NO_RUN_MS ? "no-run" : "wait";
    // The receiver reports only the default branch: nothing would ever finish these runs.
    if (
      this.#allBranches === false &&
      running.length &&
      running.every((run) => run.branch !== request.defaultBranch)
    )
      return "unsupported";
    if (running.length) return now >= request.requestedAt + CAP_MS ? "cap" : "wait";
    if (request.kind !== "run" && now < lastEnd(request.runs) + SETTLE_MS) return "wait";
    return "finished";
  }

  /** When the run list must be read next, from stored times, so that a restart keeps it. */
  #due(request: NoticeRequest): number {
    return Math.min(this.#limit(request), request.owed?.at ?? Number.POSITIVE_INFINITY);
  }

  /** When the request's own runs and limits ask for a read. */
  #limit(request: NoticeRequest): number {
    if (request.retryAt !== undefined) return request.retryAt;
    if (!request.runs.length) return request.requestedAt + NO_RUN_MS;
    if (this.#decide(request) === "unsupported") return 0;
    if (unfinished(request.runs).length) return request.requestedAt + CAP_MS;
    return request.kind === "run" ? 0 : lastEnd(request.runs) + SETTLE_MS;
  }

  /** Queue one read for a commit; every open request for it shares the result. */
  #enqueue(request: NoticeRequest, known?: NoticeRun[]): void {
    const { repository, kind, sha } = request;
    const ref = kind === "run" ? request.ref : sha;
    const key = `${repositoryKey(repository)} ${kind === "run" ? "run" : "commit"} ${ref}`;
    if (this.#queued.has(key)) return;
    this.#queued.add(key);
    this.#work = this.#work
      .then(async () => {
        const matches = (item: NoticeRequest) =>
          item.sentAt === undefined &&
          repositoryKey(item.repository) === repositoryKey(repository) &&
          (kind === "run"
            ? item.kind === "run" && item.ref === request.ref
            : item.kind !== "run" && item.sha === sha);
        if (!this.#open().some(matches)) return;
        let list = known;
        let error: unknown;
        // A list that was fetched before a reconnect does not pay the read owed for it.
        const readAt = known ? undefined : this.#now();
        try {
          list ??= (await this.#runs(repository, kind, request.ref, sha)).list;
        } catch (failure) {
          error = failure;
          console.warn(`CI notice run list unreadable: ${repository} ${ref}`, failure);
        }
        for (const item of this.#open().filter(matches)) {
          if (this.#options.signal.aborted) return;
          if (list) await this.#settle(item, list, readAt);
          else await this.#retry(item, error);
        }
      })
      .catch((error: unknown) => {
        if (!this.#options.signal.aborted)
          console.error(`CI notice check failed: ${repository} ${ref}`, error);
      })
      .finally(() => this.#queued.delete(key));
  }

  /** Close the request if this run list answers it, else keep what it shows. */
  async #settle(request: NoticeRequest, list: NoticeRun[], readAt?: number): Promise<void> {
    const seen = { ...request, runs: merge(request.runs, list) };
    const decision = this.#decide(seen);
    if (decision === "wait") {
      await this.#commit((draft) => {
        const item = draft.requests?.find((other) => this.#same(other, request));
        if (!item || item.sentAt !== undefined) return;
        item.runs = merge(item.runs, list);
        delete item.retryAt;
        delete item.retries;
        if (item.owed && readAt !== undefined && readAt >= item.owed.since) delete item.owed;
      });
      return;
    }
    await this.#close(seen, await this.#message(seen, decision));
  }

  /** A read failed. The owed read is tried again for as long as it takes. Only a request that is
   * due by its own limits gives up after a few retries, and says what is known instead of staying
   * open in silence. */
  async #retry(request: NoticeRequest, error: unknown): Promise<void> {
    const gaveUp = await this.#commit((draft): boolean => {
      const item = draft.requests?.find((other) => this.#same(other, request));
      if (!item || item.sentAt !== undefined) return false;
      const now = this.#now();
      if (item.owed && item.owed.at <= now) {
        item.owed.at = now + RETRY_MS[Math.min(item.owed.failures, RETRY_MS.length - 1)];
        item.owed.failures++;
      }
      if (this.#limit(item) > now) return false;
      const retries = item.retries ?? 0;
      if (retries >= RETRY_MS.length) return true;
      item.retries = retries + 1;
      item.retryAt = now + RETRY_MS[retries];
      return false;
    });
    if (!gaveUp) return;
    const reason = error instanceof Error ? error.message : String(error);
    const note = `The run list could not be read after ${RETRY_MS.length + 1} tries (${reason}). Nothing more will be sent.`;
    const known = request.runs.length > 0 && !unfinished(request.runs).length;
    await this.#close(
      request,
      known
        ? `${await this.#message(request, "finished")}\n${note}`
        : [this.#headline("CI state unknown", request), note, ...this.#runLines(request)].join(
            "\n",
          ),
    );
  }

  #same(a: NoticeRequest, b: NoticeRequest): boolean {
    return (
      a.session === b.session &&
      a.repository === b.repository &&
      a.kind === b.kind &&
      a.ref === b.ref &&
      a.requestedAt === b.requestedAt
    );
  }

  /** The message and the closed request commit together: one request, one message. */
  async #close(request: NoticeRequest, message: string): Promise<void> {
    let notice: (PendingCi & { session: string }) | undefined;
    await this.#commit((draft) => {
      const item = draft.requests?.find((other) => this.#same(other, request));
      if (!item || item.sentAt !== undefined) return;
      const runs = merge(item.runs, request.runs);
      // An event may have added a run while the message was composed: the next read includes it.
      if (
        runs.length > request.runs.length ||
        unfinished(runs).length > unfinished(request.runs).length
      )
        return;
      item.runs = runs;
      item.sentAt = this.#now();
      delete item.retryAt;
      delete item.retries;
      delete item.owed;
      notice = {
        type: "ci",
        id: randomUUID(),
        project: "",
        session: item.session,
        address: addressOf(item),
        message,
        createdAt: this.#now(),
      };
      draft.pending.push(notice);
    });
    if (notice) this.#options.deliver(notice);
  }

  #headline(title: string, request: NoticeRequest): string {
    const head = `${title}: ${request.repository} commit ${request.sha}`;
    return request.kind === "pull" ? `${head}\nPR #${request.ref}` : head;
  }

  #runLines(request: NoticeRequest): string[] {
    return request.runs.map((run) => `${run.name}: ${run.conclusion ?? run.status} ${run.url}`);
  }

  async #message(request: NoticeRequest, decision: Exclude<Decision, "wait">): Promise<string> {
    if (decision === "no-run")
      return [
        this.#headline("CI did not start", request),
        `No workflow run appeared within ${NO_RUN_MS / 60_000} minutes of the request. Check that the commit is pushed and that a workflow runs for it.`,
      ].join("\n");
    if (decision === "cap")
      return [
        this.#headline(`CI not finished after ${CAP_MS / 3_600_000} hours`, request),
        ...this.#runLines(request),
      ].join("\n");
    if (decision === "unsupported") {
      const branches = [...new Set(unfinished(request.runs).map((run) => run.branch))];
      return [
        this.#headline("CI notice cannot be delivered", request),
        `CI is still running on branch ${branches.join(", ")}, and the event receiver does not report runs of that branch yet. Nothing more will be sent.`,
        ...this.#runLines(request),
      ].join("\n");
    }
    return this.#finished(request);
  }

  /** A run that failed only in non-blocking jobs does not fail the commit. */
  async #failedJobs(
    request: NoticeRequest,
    run: NoticeRun,
  ): Promise<{ lines: string[]; blocking: boolean }> {
    try {
      const jobs = await failedJobs(
        this.#options.client,
        coordinates(request.repository),
        run.id,
        run.attempt,
        this.#options.signal,
      );
      return {
        lines: jobs.map(
          ({ job }) =>
            `  Failed: job "${job.name}" ${run.url}/job/${job.id}${isNonBlocking(job.name) ? " (non-blocking)" : ""}`,
        ),
        blocking: !jobs.length || jobs.some(({ job }) => !isNonBlocking(job.name)),
      };
    } catch (error) {
      if (this.#options.signal.aborted) throw error;
      console.warn(`CI notice job list unreadable: ${request.repository} run ${run.id}`, error);
      return { lines: ["  The failed jobs could not be read."], blocking: true };
    }
  }

  async #finished(request: NoticeRequest): Promise<string> {
    const lines: string[] = [];
    let blocking = false;
    let passed = false;
    let cancelled = false;
    for (const run of request.runs) {
      lines.push(`${run.name}: ${run.conclusion} ${run.url}`);
      if (run.conclusion === "success" || run.conclusion === "neutral") passed = true;
      if (run.conclusion === "cancelled") cancelled = true;
      if (!failed.has(run.conclusion ?? "")) continue;
      const jobs = await this.#failedJobs(request, run);
      lines.push(...jobs.lines);
      if (jobs.blocking) blocking = true;
      else passed = true;
    }
    lines.push(...(await this.#movedOn(request)));
    const outcome = blocking ? "failure" : cancelled ? "cancelled" : passed ? "success" : "skipped";
    const red = this.#options.store.state.redNotices;
    const reported =
      blocking &&
      request.projects.some(
        (project) => red?.[redKey(request.repository, project)] === request.sha,
      );
    return [
      this.#headline(
        `CI finished, ${outcome}${reported ? " (red already reported)" : ""}`,
        request,
      ),
      ...lines,
    ].join("\n");
  }

  /** A cancelled run is often replaced by a newer push of its branch. */
  async #movedOn(request: NoticeRequest): Promise<string[]> {
    const run = request.runs.find(
      (item) =>
        item.conclusion === "cancelled" &&
        item.branch &&
        item.headRepository?.toLowerCase() === repositoryKey(request.repository),
    );
    if (!run) return [];
    try {
      const branch = run.branch.split("/").map(encodeURIComponent).join("/");
      const ref = await this.#get<{ object: { sha: string } }>(
        `${repoPath(coordinates(request.repository))}/git/ref/heads/${branch}`,
      );
      return ref.object.sha === request.sha
        ? []
        : [`${run.branch} has moved on to ${ref.object.sha}`];
    } catch (error) {
      if (this.#options.signal.aborted) throw error;
      console.warn(`CI notice branch head unreadable: ${request.repository} ${run.branch}`, error);
      return [];
    }
  }
}
