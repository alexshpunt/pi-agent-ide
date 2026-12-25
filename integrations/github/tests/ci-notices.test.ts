import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseGithubAddress } from "#github/address.ts";
import { GithubBackend } from "#github/backend.ts";
import { GithubContext } from "#github/context.ts";
import { runBroker } from "#github/broker/broker.ts";
import { connectCiListener } from "#github/broker/listener.ts";
import type { BrokerState } from "#github/broker/store.ts";
import { CI_NOTICE_ENTRY, CiNoticeClient, parseNoticeAddress } from "#github/ci-notice.ts";
import type { CiGithubClient } from "#github/broker/github.ts";
import type { NoticeReply } from "#github/broker/notices.ts";

const HEAD = "a".repeat(40);
const NEWER = "b".repeat(40);
const MINUTE = 60_000;
const START = Date.parse("2026-03-01T10:00:00Z");
const WAIT = { timeout: 6_000, interval: 25 };
// Longer than the broker's one-second timer, to see that nothing is sent.
const quiet = () => new Promise((resolve) => setTimeout(resolve, 1_300));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Run {
  id: number;
  run_attempt: number;
  name: string;
  head_sha: string;
  head_branch: string;
  head_repository: { full_name: string };
  event: string;
  status: string;
  conclusion: string | null;
  updated_at: string;
  html_url: string;
  workflow_id: number;
  created_at: string;
}

function fixtureClient(value: unknown): CiGithubClient {
  return value as CiGithubClient;
}

const runUrl = (id: number) => `https://github.com/acme/repo/actions/runs/${id}`;

/** GitHub, the receiver and a clock, with real brokers on one socket and state file. */
async function world(options: { allBranches?: boolean; project?: boolean } = {}) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const dir = await mkdtemp(join(tmpdir(), "ci-notices-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  if (options.project) {
    const repo = join(dir, "repo");
    await mkdir(repo);
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", [
      "-C",
      repo,
      "remote",
      "add",
      "origin",
      "https://github.com/acme/repo.git",
    ]);
    await writeFile(
      join(repo, ".linear-project"),
      JSON.stringify({ workspace: "acme", project: "p1" }),
    );
  }
  const socketPath = join(dir, "broker.sock");
  const stateFile = join(dir, "state.json");
  const clock = { now: START };
  const github = {
    runs: [] as Run[],
    jobs: new Map<number, { id: number; name: string; conclusion: string; steps: [] }[]>(),
    pulls: new Map<number, string>(),
    refs: new Map<string, string>(),
    failListReads: 0,
    listReads: 0,
    /** A run list is answered only after this, with what it held when asked. */
    listAnswer: Promise.resolve(),
    jobReads: 0,
    /** A job list is answered only after this. */
    jobsAnswer: Promise.resolve(),
  };
  const run = (id: number, fields: Partial<Run> = {}): Run => ({
    id,
    run_attempt: 1,
    workflow_id: id,
    name: `workflow-${id}`,
    head_sha: HEAD,
    head_branch: "main",
    head_repository: { full_name: "acme/repo" },
    event: "push",
    status: "completed",
    conclusion: "success",
    created_at: new Date(START - 10 * MINUTE).toISOString(),
    updated_at: new Date(clock.now - 10 * MINUTE).toISOString(),
    html_url: runUrl(id),
    ...fields,
  });
  const client = fixtureClient({
    graphql: async () => ({
      r0: { defaultBranchRef: { name: "main", target: { oid: "c".repeat(40) } } },
    }),
    rest: async (_method: string, route: string) => {
      if (route.startsWith("/installation/repositories"))
        return { data: { repositories: [{ full_name: "acme/repo", default_branch: "main" }] } };
      const list = /\/actions\/runs\?head_sha=([0-9a-f]{40})/.exec(route);
      if (list) {
        github.listReads++;
        if (github.failListReads > 0) {
          github.failListReads--;
          throw new Error("fixture read failure");
        }
        const runs = structuredClone(github.runs.filter((item) => item.head_sha === list[1]));
        await github.listAnswer;
        return { data: { workflow_runs: runs } };
      }
      const jobs = /\/actions\/runs\/(\d+)\/attempts\/\d+\/jobs/.exec(route);
      if (jobs) {
        github.jobReads++;
        await github.jobsAnswer;
        return { data: { jobs: github.jobs.get(Number(jobs[1])) ?? [] } };
      }
      const single = /\/actions\/runs\/(\d+)$/.exec(route);
      if (single) return { data: github.runs.find((item) => item.id === Number(single[1])) };
      const pull = /\/pulls\/(\d+)$/.exec(route);
      if (pull) return { data: { head: { sha: github.pulls.get(Number(pull[1])) } } };
      const ref = /\/git\/ref\/heads\/(.+)$/.exec(route);
      if (ref) return { data: { object: { sha: github.refs.get(ref[1]) } } };
      // The default-branch status of a managed repository.
      if (route.includes("/actions/workflows") && !route.includes("/runs"))
        return { data: { total_count: 1, workflows: [{ id: 1, state: "active" }] } };
      if (route.includes("/runs?"))
        return {
          data: {
            total_count: 1,
            workflow_runs: [run(1, { head_sha: "c".repeat(40), workflow_id: 1 })],
          },
        };
      if (route.includes("/compare/")) return { data: { total_commits: 0, commits: [] } };
      if (route.includes("/pulls?")) return { data: [] };
      throw new Error(`Unexpected route ${route}`);
    },
    request: async () => ({ bytes: new TextEncoder().encode("##[error]fixture failure") }),
  });

  const receiver = { allBranches: options.allBranches ?? true, connections: 0 };
  let stream: ServerResponse | undefined;
  let seq = 0;
  const server = createServer((_request, response) => {
    stream = response;
    receiver.connections++;
    response.writeHead(200, {
      "content-type": "text/event-stream",
      ...(receiver.allBranches ? { "x-workflow-run-branches": "all" } : {}),
    });
    response.write(": connected\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server unavailable");

  /** A completed run arrives on the stream. */
  const complete = (item: Run) => {
    const event = {
      seq: ++seq,
      delivery: `d${seq}`,
      event: "workflow_run",
      receivedAt: new Date(clock.now).toISOString(),
      repository: "acme/repo",
      defaultBranch: "main",
      payload: { action: "completed", workflow_run: item },
    };
    stream?.write(`id: ${seq}\nevent: github\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const finish = (id: number, conclusion = "success") => {
    const item = github.runs.find((other) => other.id === id);
    if (!item) throw new Error(`No run ${id}`);
    Object.assign(item, {
      status: "completed",
      conclusion,
      updated_at: new Date(clock.now).toISOString(),
    });
    return item;
  };

  async function start() {
    const abort = new AbortController();
    const before = receiver.connections;
    const running = runBroker({
      client,
      roots: [dir],
      workspace: "acme",
      stateFile,
      socketPath,
      url: `http://127.0.0.1:${address && typeof address !== "string" ? address.port : 0}`,
      token: "token",
      signal: abort.signal,
      now: () => clock.now,
    });
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      abort.abort();
      await running;
    };
    cleanups.push(stop);
    await vi.waitFor(() => expect(receiver.connections).toBeGreaterThan(before), WAIT);
    // The stream capability is known once the broker has read the response headers.
    await vi.waitFor(async () => {
      expect(await ask("offers", "session-1")).toMatchObject({ allBranches: receiver.allBranches });
    }, WAIT);
    return stop;
  }

  /** The receiver drops the stream, and the broker connects again. */
  async function reconnect() {
    const before = receiver.connections;
    stream?.end();
    await vi.waitFor(() => expect(receiver.connections).toBeGreaterThan(before), WAIT);
  }

  async function ask(
    action: "offers" | "request" | "status" | "cancel",
    session: string,
    target?: { kind: "commit" | "pull" | "run"; ref: string },
    repository = "acme/repo",
    projects = ["p1"],
  ): Promise<NoticeReply> {
    const socket = connect(socketPath);
    socket.setEncoding("utf8");
    try {
      await once(socket, "connect");
      socket.write(
        `${JSON.stringify({ type: "ci-notice", action, session, projects, repository, target })}\n`,
      );
      let buffer = "";
      while (!buffer.includes("\n")) buffer += String((await once(socket, "data"))[0]);
      return JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as NoticeReply;
    } finally {
      socket.destroy();
    }
  }

  /** The messages a session receives while it listens. */
  async function listen(session: string, projects: string[] = []) {
    const messages: { id: string; message: string; address: string }[] = [];
    let buffer = "";
    const socket = connect(socketPath);
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const frame = JSON.parse(line) as { type: string; session?: string } & (typeof messages)[0];
        if (frame.type !== "ci" || (projects.length ? !!frame.session : frame.session !== session))
          continue;
        // Delivery is at least once: a session keeps one message per id.
        if (!messages.some((message) => message.id === frame.id)) messages.push(frame);
        socket.write(`${JSON.stringify({ type: "ack", id: frame.id })}\n`);
      }
    });
    await once(socket, "connect");
    socket.write(`${JSON.stringify({ type: "subscribe", projects, session })}\n`);
    cleanups.push(() => socket.destroy());
    return messages;
  }

  /** A saved session that asked for a notice before and is opened again. */
  async function resume(session: string) {
    vi.stubEnv("PI_GITHUB_BROKER_SOCKET", socketPath);
    cleanups.push(() => vi.unstubAllEnvs());
    const sessionFile = join(dir, `${session}.jsonl`);
    const handlers = new Map<string, ((...args: unknown[]) => unknown)[]>();
    const events = new Map<string, (value: unknown) => void>();
    const sent: { content: string; details: { id: string } }[] = [];
    const pi = {
      on: (name: string, handler: (...args: unknown[]) => unknown) =>
        handlers.set(name, [...(handlers.get(name) ?? []), handler]),
      events: {
        on: (name: string, handler: (value: unknown) => void) => events.set(name, handler),
      },
      sendMessage: (message: (typeof sent)[number]) => sent.push(message),
      appendEntry: () => {},
    };
    const client = new CiNoticeClient(pi as never);
    connectCiListener(pi as never, client);
    const fire = async (name: string) => {
      for (const handler of handlers.get(name) ?? [])
        await handler(
          {},
          {
            cwd: dir,
            mode: "tui",
            isIdle: () => true,
            hasPendingMessages: () => false,
            sessionManager: {
              getSessionFile: () => sessionFile,
              getSessionId: () => session,
              getEntries: () => [{ type: "custom", customType: CI_NOTICE_ENTRY }],
            },
          },
        );
    };
    cleanups.push(() => fire("session_shutdown"));
    await fire("session_start");
    await fire("agent_end");
    return {
      sent,
      async request(source: string) {
        const address = parseNoticeAddress(source);
        if (!address) throw new Error(`Not a CI notice address: ${source}`);
        return client.request(address);
      },
      pendingWork() {
        const items: unknown[] = [];
        events.get("agent:pending-work")?.({
          version: 1,
          add: (item: unknown) => items.push(item),
        });
        return items;
      },
      async persist() {
        for (const { details } of sent)
          await appendFile(
            sessionFile,
            `${JSON.stringify({ type: "custom_message", customType: "github-ci-broker", details })}\n`,
          );
        await fire("message_end");
      },
    };
  }

  return {
    resume,
    dir,
    socketPath,
    stateFile,
    clock,
    github,
    receiver,
    run,
    finish,
    complete,
    start,
    reconnect,
    ask,
    listen,
    stream: () => stream,
  };
}

const commit = { kind: "commit", ref: HEAD } as const;

it("wakes a resumed session and shows the request as pending work until then", async () => {
  const w = await world();
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  await w.start();
  await w.ask("request", "session-1", commit);
  const session = await w.resume("session-1");
  await vi.waitFor(() => expect(session.pendingWork()).toHaveLength(1), WAIT);
  expect(session.pendingWork()).toMatchObject([
    { kind: "ci notice", state: "waiting", wakes: true, summary: "acme/repo aaaaaaa" },
  ]);
  w.complete(w.finish(1));
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(session.sent).toHaveLength(1), WAIT);
  expect(session.sent[0].content).toContain(runUrl(1));
  await session.persist();
  await vi.waitFor(async () => {
    const state = JSON.parse(await readFile(w.stateFile, "utf8")) as BrokerState;
    expect(state.pending).toEqual([]);
  }, WAIT);
  expect(session.pendingWork()).toEqual([]);
});

it("keeps a resumed session waiting until it saves a message sent while it was closed", async () => {
  const w = await world();
  w.github.runs = [w.run(1)];
  await w.start();
  expect(await w.ask("request", "session-1", commit)).toMatchObject({ state: "finished" });
  await vi.waitFor(async () => {
    const state = JSON.parse(await readFile(w.stateFile, "utf8")) as BrokerState;
    expect(state.pending).toHaveLength(1);
  }, WAIT);
  const session = await w.resume("session-1");
  await vi.waitFor(() => expect(session.sent).toHaveLength(1), WAIT);
  await vi.waitFor(() => expect(session.pendingWork()).toHaveLength(1), WAIT);
  await session.persist();
  await vi.waitFor(() => expect(session.pendingWork()).toEqual([]), WAIT);
});

it("sends one message with every result after the last of two workflows", async () => {
  const w = await world();
  w.github.runs = [
    w.run(1, { status: "in_progress", conclusion: null }),
    w.run(2, { status: "queued", conclusion: null }),
  ];
  w.github.jobs.set(2, [
    { id: 20, name: "unit", conclusion: "failure", steps: [] },
    { id: 21, name: "lint", conclusion: "success", steps: [] },
  ]);
  await w.start();
  const messages = await w.listen("session-1");
  const reply = await w.ask("request", "session-1", commit);
  expect(reply).toMatchObject({ ok: true, state: "requested", sha: HEAD });
  w.complete(w.finish(1));
  await quiet();
  expect(messages).toHaveLength(0);
  w.complete(w.finish(2, "failure"));
  await quiet();
  // A follow-up run may still appear for 30 seconds.
  expect(messages).toHaveLength(0);
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
  const [{ message, address }] = messages;
  expect(address).toBe(`github://acme/repo/commits/${HEAD}/ci-notice`);
  expect(message).toContain("failure");
  expect(message).toContain(HEAD);
  expect(message).toContain(runUrl(1));
  expect(message).toContain(`${runUrl(2)}/job/20`);
  expect(message).not.toContain("/job/21");
  await quiet();
  expect(messages).toHaveLength(1);
});

it("keeps the request open for a follow-up run that starts within 30 seconds", async () => {
  const w = await world();
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  await w.start();
  const messages = await w.listen("session-1");
  await w.ask("request", "session-1", commit);
  w.complete(w.finish(1));
  w.github.runs.push(w.run(2, { status: "in_progress", conclusion: null }));
  w.clock.now += 31_000;
  await quiet();
  expect(messages).toHaveLength(0);
  w.complete(w.finish(2));
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
  expect(messages[0].message).toContain(runUrl(2));
});

it.each([
  { conclusion: "success", jobs: [], outcome: "success" },
  { conclusion: "skipped", jobs: [], outcome: "skipped" },
  { conclusion: "timed_out", jobs: [], outcome: "failure" },
  { conclusion: "cancelled", jobs: [], outcome: "cancelled" },
  {
    conclusion: "failure",
    jobs: [{ id: 30, name: "e2e (non-blocking)", conclusion: "failure", steps: [] as [] }],
    outcome: "success",
  },
])(
  "answers a finished $conclusion run at once as $outcome",
  async ({ conclusion, jobs, outcome }) => {
    const w = await world();
    w.github.runs = [w.run(1, { conclusion })];
    w.github.jobs.set(1, jobs);
    w.github.refs.set("main", NEWER);
    await w.start();
    const messages = await w.listen("session-1");
    expect(await w.ask("request", "session-1", commit)).toMatchObject({ state: "finished" });
    await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
    expect(messages[0].message.split("\n")[0]).toContain(outcome);
    // A cancelled run says which newer commit replaced it.
    expect(messages[0].message.includes(NEWER)).toBe(conclusion === "cancelled");
  },
);

it("follows a single run and the head of a pull request", async () => {
  const w = await world();
  w.github.pulls.set(7, HEAD);
  w.github.runs = [
    w.run(1, { status: "in_progress", conclusion: null, head_branch: "topic" }),
    w.run(2, { status: "in_progress", conclusion: null, head_branch: "topic" }),
  ];
  await w.start();
  const messages = await w.listen("session-1");
  await w.ask("request", "session-1", { kind: "run", ref: "1" });
  expect(await w.ask("request", "session-1", { kind: "pull", ref: "7" })).toMatchObject({
    state: "requested",
    sha: HEAD,
  });
  w.complete(w.finish(1));
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
  expect(messages[0].address).toBe("github://acme/repo/actions/runs/1/ci-notice");
  expect(messages[0].message).not.toContain(runUrl(2));
  w.complete(w.finish(2));
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(messages).toHaveLength(2), WAIT);
  expect(messages[1].address).toBe("github://acme/repo/pulls/7/ci-notice");
  expect(messages[1].message).toContain("#7");
  expect(messages[1].message).toContain(HEAD);
});

it("says that CI did not start when no run appears within 10 minutes", async () => {
  const w = await world();
  await w.start();
  const messages = await w.listen("session-1");
  expect(await w.ask("request", "session-1", commit)).toMatchObject({ state: "requested" });
  w.clock.now += 9 * MINUTE;
  await quiet();
  expect(messages).toHaveLength(0);
  w.clock.now += 2 * MINUTE;
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
  expect(messages[0].message).toContain(HEAD);
  expect(await w.ask("status", "session-1", commit)).toMatchObject({ state: "sent" });
  // No result was delivered, so the same request waits again.
  expect(await w.ask("request", "session-1", commit)).toMatchObject({ state: "requested" });
});

it("closes a request that is still unfinished after 48 hours", async () => {
  const w = await world();
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  await w.start();
  const messages = await w.listen("session-1");
  await w.ask("request", "session-1", commit);
  w.clock.now += 48 * 60 * MINUTE + 1;
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
  expect(messages[0].message).toContain(runUrl(1));
  // The run is still unfinished: a repeat waits for it again.
  expect(await w.ask("request", "session-1", commit)).toMatchObject({ state: "requested" });
  w.complete(w.finish(1));
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(messages).toHaveLength(2), WAIT);
});

it("keeps one request per session and target, and cancels only that one", async () => {
  const w = await world();
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  await w.start();
  const first = await w.listen("session-1");
  const second = await w.listen("session-2");
  await w.ask("request", "session-1", commit);
  await w.ask("request", "session-2", commit);
  expect(await w.ask("request", "session-1", commit)).toMatchObject({ state: "already-requested" });
  expect(await w.ask("cancel", "session-2", commit)).toMatchObject({ state: "cancelled" });
  expect(await w.ask("status", "session-2", commit)).toMatchObject({ state: "none" });
  w.complete(w.finish(1));
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(first).toHaveLength(1), WAIT);
  expect(second).toHaveLength(0);
  expect(await w.ask("request", "session-1", commit)).toMatchObject({
    state: "already-delivered",
  });
  await quiet();
  expect(first).toHaveLength(1);
  // A rerun is new CI, so it can be asked for again.
  Object.assign(w.github.runs[0], { run_attempt: 2, status: "in_progress", conclusion: null });
  expect(await w.ask("request", "session-1", commit)).toMatchObject({ state: "requested" });
});

it("keeps one message when the request is repeated during the 30 second wait", async () => {
  const w = await world();
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  await w.start();
  const messages = await w.listen("session-1");
  await w.ask("request", "session-1", commit);
  w.complete(w.finish(1));
  w.clock.now += 5_000;
  expect(await w.ask("request", "session-1", commit)).toMatchObject({ state: "already-requested" });
  w.clock.now += 26_000;
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
  await quiet();
  expect(messages).toHaveLength(1);
});

it("delivers what finished while the broker was down", async () => {
  const w = await world();
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  const stop = await w.start();
  await w.ask("request", "session-1", commit);
  await stop();
  // No event for this completion ever arrives.
  w.finish(1);
  w.clock.now += 5 * MINUTE;
  await w.start();
  const messages = await w.listen("session-1");
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
  expect(messages[0].message).toContain(runUrl(1));
}, 20_000);

it("retries a failed run list instead of losing the message", async () => {
  const w = await world();
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  await w.start();
  const messages = await w.listen("session-1");
  await w.ask("request", "session-1", commit);
  w.github.failListReads = 1;
  w.complete(w.finish(1));
  w.clock.now += 31_000;
  const reads = w.github.listReads;
  await vi.waitFor(() => expect(w.github.listReads).toBeGreaterThan(reads), WAIT);
  await quiet();
  expect(messages).toHaveLength(0);
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
});

it("keeps the read owed after a reconnect until one succeeds", async () => {
  const w = await world();
  w.github.runs = [1, 2].map((id) => w.run(id, { status: "in_progress", conclusion: null }));
  await w.start();
  const messages = await w.listen("session-1");
  await w.ask("request", "session-1", commit);
  // The completion of the first run is lost, and then GitHub cannot be read for a while.
  w.finish(1);
  w.github.failListReads = 5;
  await w.reconnect();
  await vi.waitFor(() => expect(w.github.failListReads).toBeLessThan(5), WAIT);
  w.complete(w.finish(2));
  // More failures than a due request survives do not close this one: it is not due.
  await vi.waitFor(
    () => {
      w.clock.now += 11 * MINUTE;
      expect(messages).toHaveLength(1);
    },
    { timeout: 20_000, interval: 100 },
  );
  expect(w.clock.now).toBeLessThan(START + 48 * 60 * MINUTE);
  expect(messages[0].message).toContain(`workflow-1: success ${runUrl(1)}`);
  expect(messages[0].message).toContain(`workflow-2: success ${runUrl(2)}`);
}, 40_000);

it("refuses a repository the App does not have", async () => {
  const w = await world();
  await w.start();
  expect(await w.ask("request", "session-1", commit, "acme/other")).toMatchObject({ ok: false });
  expect(await w.ask("status", "session-1", commit, "acme/other")).toMatchObject({ state: "none" });
  // Enterprise-managed logins hold "_": such an owner is a question like any other.
  const source = `github://acme_corp/repo/commits/${HEAD}/ci-notice`;
  expect(parseNoticeAddress(source)?.repository).toBe("acme_corp/repo");
  expect(await w.ask("status", "session-1", commit, "acme_corp/repo")).toMatchObject({
    state: "none",
  });
});

it("offers only default-branch notices until the receiver sends every branch", async () => {
  const w = await world({ allBranches: false });
  w.github.pulls.set(7, NEWER);
  w.github.runs = [
    w.run(1, { status: "in_progress", conclusion: null }),
    w.run(2, { status: "in_progress", conclusion: null, head_sha: NEWER, head_branch: "topic" }),
  ];
  await w.start();
  const messages = await w.listen("session-1");
  const pull = { kind: "pull", ref: "7" } as const;
  const branch = { kind: "commit", ref: NEWER } as const;
  expect(await w.ask("request", "session-1", pull)).toMatchObject({ ok: false });
  expect(await w.ask("request", "session-1", branch)).toMatchObject({ ok: false });
  expect(await w.ask("request", "session-1", commit)).toMatchObject({ state: "requested" });
  w.complete(w.finish(1));
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
  // The receiver is deployed: the next connection says so.
  w.receiver.allBranches = true;
  w.stream()?.end();
  await vi.waitFor(async () => {
    expect(await w.ask("offers", "session-1")).toMatchObject({ allBranches: true });
  }, WAIT);
  expect(await w.ask("request", "session-1", pull)).toMatchObject({ state: "requested" });
});

it("keeps a completion that arrives while the request reads the run list", async () => {
  const w = await world();
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  await w.start();
  const messages = await w.listen("session-1");
  let answer = () => {};
  w.github.listAnswer = new Promise((resolve) => (answer = resolve));
  const reply = w.ask("request", "session-1", commit);
  await vi.waitFor(() => expect(w.github.listReads).toBe(1), WAIT);
  w.complete(w.finish(1));
  await vi.waitFor(async () => {
    const state = JSON.parse(await readFile(w.stateFile, "utf8")) as BrokerState;
    expect(state.seq).toBe(1);
  }, WAIT);
  answer();
  expect(await reply).toMatchObject({ state: "requested" });
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
});

it("includes a follow-up run that finishes while the message is composed", async () => {
  const w = await world();
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  await w.start();
  const messages = await w.listen("session-1");
  await w.ask("request", "session-1", commit);
  let answer = () => {};
  w.github.jobsAnswer = new Promise((resolve) => (answer = resolve));
  w.complete(w.finish(1, "failure"));
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(w.github.jobReads).toBe(1), WAIT);
  const followUp = w.run(2, { updated_at: new Date(w.clock.now).toISOString() });
  w.github.runs.push(followUp);
  w.complete(followUp);
  await vi.waitFor(async () => {
    const state = JSON.parse(await readFile(w.stateFile, "utf8")) as BrokerState;
    expect(state.seq).toBe(2);
  }, WAIT);
  answer();
  await quiet();
  expect(messages).toHaveLength(0);
  w.clock.now += 31_000;
  await vi.waitFor(() => expect(messages).toHaveLength(1), WAIT);
  expect(messages[0].message).toContain(runUrl(2));
});

it("shows the notice address on cards and merge results only where the broker accepts it", async () => {
  const w = await world({ allBranches: false });
  vi.stubEnv("PI_GITHUB_BROKER_SOCKET", w.socketPath);
  cleanups.push(() => vi.unstubAllEnvs());
  const web = "https://github.com/acme/repo";
  const pull = {
    number: 7,
    html_url: `${web}/pull/7`,
    title: "Change",
    state: "open",
    body: "",
    head: { sha: HEAD, ref: "topic" },
    base: { sha: NEWER, ref: "main" },
  };
  const resources: Record<string, unknown> = {
    [`GET /repos/acme/repo/commits/${HEAD}`]: { sha: HEAD, html_url: `${web}/commit/${HEAD}` },
    "GET /repos/acme/repo/actions/runs/5": { id: 5, event: "push", html_url: runUrl(5) },
    "GET /repos/acme/repo/actions/runs/6": { id: 6, event: "pull_request", html_url: runUrl(6) },
    "GET /repos/acme/repo/pulls/7": pull,
    "PUT /repos/acme/repo/pulls/7/merge": { merged: true, sha: NEWER },
  };
  const client = async () =>
    ({
      rest: async (method: string, route: string) => ({ data: resources[`${method} ${route}`] }),
    }) as never;
  const context = new GithubContext(client);
  const backend = new GithubBackend(client);
  const address = (source: string) => {
    const parsed = parseGithubAddress(source);
    if (!parsed) throw new Error(`Not an address: ${source}`);
    return parsed;
  };
  const line = (content: string | undefined) =>
    content?.split("\n").find((text) => text.startsWith("CI notice: "));
  const lines = async () => {
    const merge = await backend.perform(
      address("github://acme/repo/pulls/7/merge"),
      JSON.stringify({ sha: HEAD, merge_method: "squash" }),
      ".",
      undefined,
      async () => true,
    );
    return {
      commit: line((await context.read(`${web}/commit/${HEAD}`, "."))?.content),
      run: line((await context.read(runUrl(5), "."))?.content),
      pullRun: line((await context.read(runUrl(6), "."))?.content),
      checks: line((await context.read(`${web}/pull/7/checks`, "."))?.content),
      pull: line((await backend.read(address("github://acme/repo/pulls/7"), ".")).content),
      merge: merge.ciNotice,
    };
  };
  const notice = (path: string) => `CI notice: github://acme/repo/${path}/ci-notice`;

  // Without a broker nothing new is shown.
  expect(Object.values(await lines()).filter(Boolean)).toEqual([]);
  await w.start();
  const defaultBranchOnly = {
    commit: notice(`commits/${HEAD}`),
    run: notice("actions/runs/5"),
    pullRun: undefined,
    checks: undefined,
    pull: undefined,
    merge: notice(`commits/${NEWER}`),
  };
  expect(await lines()).toEqual(defaultBranchOnly);
  w.receiver.allBranches = true;
  w.stream()?.end();
  await vi.waitFor(async () => {
    expect(await w.ask("offers", "session-1")).toMatchObject({ allBranches: true });
  }, WAIT);
  expect(await lines()).toEqual({
    ...defaultBranchOnly,
    pullRun: notice("actions/runs/6"),
    checks: notice("pulls/7"),
    pull: notice("pulls/7"),
  });
});

it("asks with the folder's projects only from the folder's manager", async () => {
  const w = await world();
  await writeFile(
    join(w.dir, ".linear-project"),
    JSON.stringify({ workspace: "acme", project: "p1", listen: "ci" }),
  );
  w.github.runs = [w.run(1, { status: "in_progress", conclusion: null })];
  await w.start();
  const source = `github://acme/repo/commits/${HEAD}/ci-notice`;
  for (const [session, guest] of [
    ["executor", "1"],
    ["manager", "0"],
  ]) {
    vi.stubEnv("HERDR_GUEST", guest);
    await (await w.resume(session)).request(source);
  }
  const state = JSON.parse(await readFile(w.stateFile, "utf8")) as BrokerState;
  expect(state.requests?.map((request) => [request.session, request.projects])).toEqual([
    ["executor", []],
    ["manager", ["p1"]],
  ]);
});

it("marks the message when the project already got the red notice for this commit", async () => {
  const w = await world({ project: true });
  await w.start();
  const project = await w.listen("manager", ["p1"]);
  const red = w.run(5, { conclusion: "failure", created_at: new Date(START).toISOString() });
  w.github.runs = [red];
  w.github.jobs.set(5, [{ id: 50, name: "unit", conclusion: "failure", steps: [] }]);
  w.complete(red);
  // The project gets its red notice first.
  await vi.waitFor(() => expect(project).toHaveLength(1), WAIT);
  const manager = await w.listen("session-1");
  const other = await w.listen("session-2");
  await w.ask("request", "session-1", commit);
  await w.ask("request", "session-2", commit, "acme/repo", []);
  await vi.waitFor(() => expect([...manager, ...other]).toHaveLength(2), WAIT);
  expect(manager[0].message.split("\n")[0]).not.toBe(other[0].message.split("\n")[0]);
});
