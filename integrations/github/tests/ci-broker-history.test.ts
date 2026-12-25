import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runBroker } from "#github/broker/broker.ts";
import type { CiGithubClient, CiRun } from "#github/broker/github.ts";
import type { BrokerState } from "#github/broker/store.ts";

function run(id: number, conclusion: "success" | "failure" | "cancelled"): CiRun {
  const time = new Date(Date.UTC(2026, 0, id)).toISOString();
  return {
    id,
    run_attempt: 1,
    workflow_id: 1,
    name: "CI",
    head_sha: `sha-${id}`,
    head_branch: "develop",
    event: "push",
    status: "completed",
    conclusion,
    created_at: time,
    updated_at: time,
    html_url: `https://github.com/acme/repo/actions/runs/${id}`,
  };
}

function fixtureClient(value: unknown): CiGithubClient {
  return value as CiGithubClient;
}

function pull(number: number, title: string, branch: string) {
  return {
    number,
    title,
    html_url: `https://github.com/acme/repo/pull/${number}`,
    head: { ref: branch },
    merged_at: "2026-01-01T00:00:00Z",
  };
}
type FakePull = ReturnType<typeof pull>;

/** GitHub as the broker reads it: workflows and their runs, with a switchable listing. */
function fakeGithub() {
  const github = {
    runs: [] as CiRun[],
    workflows: [1],
    listing: "ok" as "ok" | "fails" | "truncated",
    listReads: 0,
    /** The newest commit of the branch, as a reconciliation sees it. */
    head: "head",
    /** The `base...head` of every commit comparison the broker asked for. */
    compared: [] as string[],
    /** The commits every comparison answers, each with the merged PRs that contain it. */
    changes: [] as { sha: string; message: string; pulls: FakePull[] }[],
    /** Job logs have expired and the commit comparison is refused. */
    noticeReadsFail: false,
  };
  const client = fixtureClient({
    graphql: async () => ({
      r0: { defaultBranchRef: { name: "develop", target: { oid: github.head } } },
    }),
    rest: async (_method: string, route: string) => {
      if (route.includes("/actions/workflows?")) {
        github.listReads++;
        if (github.listing === "fails") throw new Error("fixture: GitHub unavailable");
        const workflows = github.workflows.map((id) => ({ id, state: "active" }));
        const unlisted = github.listing === "truncated" ? 1 : 0;
        return { data: { total_count: workflows.length + unlisted, workflows } };
      }
      if (route.includes("/runs?"))
        return { data: { total_count: github.runs.length, workflow_runs: github.runs } };
      if (route.includes("/jobs?"))
        return { data: { jobs: [{ id: 20, name: "test", conclusion: "failure" }] } };
      if (route.includes("/compare/")) {
        github.compared.push(decodeURIComponent(route.split("/compare/")[1].split("?")[0]));
        if (github.noticeReadsFail) throw new Error("fixture: comparison refused");
        const commits = github.changes.map(({ sha, message }) => ({
          sha,
          commit: { message },
          html_url: `https://github.com/acme/repo/commit/${sha}`,
        }));
        return { data: { total_commits: commits.length, commits } };
      }
      if (route.includes("/pulls?")) {
        const change = github.changes.find(({ sha }) => route.includes(`/commits/${sha}/`));
        return { data: change?.pulls ?? [] };
      }
      throw new Error(`Unexpected route ${route}`);
    },
    request: async () => {
      if (github.noticeReadsFail) throw new Error("fixture: log expired");
      return { bytes: new TextEncoder().encode("##[error]fixture failure") };
    },
  });
  return Object.assign(github, { client });
}

/** A broker that starts while `acme/repo` has no project binding yet. */
async function startBroker() {
  const dir = await mkdtemp(join(tmpdir(), "ci-broker-"));
  const stateFile = join(dir, "state.json");
  const github = fakeGithub();
  let response: ServerResponse | undefined;
  let connections = 0;
  const server = createServer((_req, res) => {
    response = res;
    connections++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": connected\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server unavailable");
  const abort = new AbortController();
  const running = runBroker({
    client: github.client,
    roots: [dir],
    workspace: "acme",
    stateFile,
    socketPath: join(dir, "broker.sock"),
    url: `http://127.0.0.1:${address.port}`,
    token: "token",
    signal: abort.signal,
  });
  const state = async () => JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
  await vi.waitFor(state);
  let seq = 0;

  async function send(event: string, payload: unknown): Promise<BrokerState> {
    const data = {
      seq: ++seq,
      delivery: `d${seq}`,
      event,
      receivedAt: "2026-01-01T00:00:00Z",
      repository: "acme/repo",
      defaultBranch: "develop",
      payload,
    };
    response?.write(`id: ${seq}\nevent: github\ndata: ${JSON.stringify(data)}\n\n`);
    return vi.waitFor(async () => {
      const current = await state();
      expect(current.seq).toBe(seq);
      return current;
    });
  }

  return {
    github,
    send,
    state,
    async bind() {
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
    },
    /** The run finishes on GitHub and its webhook reaches the broker. */
    complete(finished: CiRun) {
      github.runs = [finished, ...github.runs];
      return send("workflow_run", { action: "completed", workflow_run: finished });
    },
    /** A reset event makes the broker reconcile every bound repository. */
    async reset() {
      const reads = github.listReads;
      response?.write(`event: reset\ndata: {"oldestSeq":1,"latestSeq":${seq}}\n\n`);
      await vi.waitFor(() => expect(github.listReads).toBeGreaterThan(reads));
      // The event behind the reset is handled after the reconciliation commits.
      return send("ping", {});
    },
    async reconnect() {
      const previous = connections;
      const reads = github.listReads;
      response?.end();
      await vi.waitFor(
        () => {
          expect(connections).toBeGreaterThan(previous);
          expect(github.listReads).toBeGreaterThan(reads);
        },
        { timeout: 10_000 },
      );
      return send("ping", {});
    },
    async stop() {
      abort.abort();
      await running;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const notices = (state: BrokerState) => state.pending.map((event) => event.kind);
/** For each line of a message that names a fixture change: the changes it names. */
const namedPerLine = (message: string, names: string[]) =>
  message
    .split("\n")
    .map((line) => names.filter((name) => line.includes(name)))
    .filter((named) => named.length);
const branch = (state: BrokerState) => state.branches["acme/repo"];

let broker: Awaited<ReturnType<typeof startBroker>>;
beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  broker = await startBroker();
  await broker.bind();
});
afterEach(async () => {
  await broker.stop();
  vi.restoreAllMocks();
});

describe("CI broker changes since the last green commit", () => {
  it("keeps on a PR's line the task IDs of all its commits", async () => {
    await broker.complete(run(1, "success"));
    const earlier = pull(1281, "Keep the queue short", "lpt-3100");
    const later = pull(1282, "LPT-3108: read a CI notice", "lpt-3108");
    // The second commit is also in the later PR, so it has the task IDs of both.
    broker.github.changes = [
      { sha: "a1", message: "one", pulls: [earlier] },
      { sha: "a2", message: "two", pulls: [earlier, later] },
    ];
    const state = await broker.complete(run(2, "failure"));

    const idsPerLine = state.pending[0].message
      .split("\n")
      .flatMap((line) => (line.match(/LPT-\d+/gi) ? [line.match(/LPT-\d+/gi)] : []));
    expect(idsPerLine).toEqual([
      ["LPT-3100", "LPT-3108"],
      ["LPT-3100", "LPT-3108"],
    ]);
  });

  it("lists each PR once, with its task ID once, and keeps commits without a PR", async () => {
    await broker.complete(run(1, "success"));
    const several = pull(1281, "Keep the queue short", "lpt-3100");
    const named = pull(1282, "LPT-3108: read a CI notice", "lpt-3108");
    broker.github.changes = [
      { sha: "a1", message: "one", pulls: [several] },
      { sha: "a2", message: "Direct commit\n\nIts body", pulls: [] },
      { sha: "a3", message: "two", pulls: [several] },
      { sha: "a4", message: "three", pulls: [named] },
      { sha: "a5", message: "four", pulls: [several] },
    ];
    await broker.complete(run(2, "failure"));
    const state = await broker.complete(run(3, "success"));

    expect(notices(state)).toEqual(["red", "green"]);
    const changes = ["Keep the queue short", "Direct commit", "read a CI notice"];
    for (const { message } of state.pending) {
      expect(namedPerLine(message, changes)).toEqual(changes.map((change) => [change]));
      expect(message.match(/LPT-3100/gi)).toHaveLength(1);
      expect(message.match(/LPT-3108/gi)).toHaveLength(1);
    }
  });
});

describe("CI broker history of a repository bound after its start", () => {
  it("reads the history once and reports the red run and then green again", async () => {
    const red = await broker.complete(run(1, "failure"));
    expect(branch(red)?.complete).toBe(true);
    expect(branch(red)?.state.status).toBe("red");
    expect(notices(red)).toEqual(["red"]);

    const green = await broker.complete(run(2, "success"));
    expect(branch(green)?.state.status).toBe("green");
    expect(branch(green)?.lastGreen).toBe("sha-2");
    expect(notices(green)).toEqual(["red", "green"]);
    expect(broker.github.listReads).toBe(1);

    expect(notices(await broker.reset())).toEqual(["red", "green"]);
    expect(notices(await broker.reconnect())).toEqual(["red", "green"]);
  }, 20_000);

  it("describes the run of the event when the run list does not have it yet", async () => {
    broker.github.runs = [run(1, "success")];
    const red = await broker.send("workflow_run", {
      action: "completed",
      workflow_run: run(2, "failure"),
    });
    expect(notices(red)).toEqual(["red"]);
    expect(red.pending[0]?.message).toContain(run(2, "failure").html_url);
  });

  it("describes the run of the event, not an older failure of another workflow", async () => {
    broker.github.workflows = [2, 1];
    broker.github.runs = [{ ...run(1, "failure"), workflow_id: 2 }];

    const red = await broker.complete(run(2, "failure"));
    expect(notices(red)).toEqual(["red"]);
    expect(red.pending[0]?.message).toContain(run(2, "failure").html_url);
  });

  it("names the run that proves the recovery, not a late webhook of an older failure", async () => {
    broker.github.listing = "fails";
    await broker.complete(run(2, "failure"));

    broker.github.listing = "ok";
    broker.github.runs = [run(3, "success")];
    const green = await broker.send("workflow_run", {
      action: "completed",
      workflow_run: run(1, "failure"),
    });
    expect(notices(green)).toEqual(["red", "green"]);
    expect(green.pending[1]?.message).toContain(run(3, "success").html_url);
    expect(green.pending[1]?.message).not.toContain(run(1, "failure").html_url);
  });

  it("claims green again only from a complete history after failed reads", async () => {
    broker.github.listing = "fails";
    const red = await broker.complete(run(1, "failure"));
    expect(notices(red)).toEqual(["red"]);
    expect(branch(red)?.complete).toBe(false);

    const unproven = await broker.complete(run(2, "success"));
    expect(notices(unproven)).toEqual(["red"]);
    expect(branch(unproven)?.state.status).toBe("red");

    // A successful receiver deploy does not prove the workflows green either.
    const deployed = await broker.send("receiver_deploy", { sha: "sha-2", status: "succeeded" });
    expect(notices(deployed)).toEqual(["red"]);
    expect(branch(deployed)?.state.status).toBe("red");

    broker.github.listing = "ok";
    const proven = await broker.complete(run(3, "success"));
    expect(branch(proven)?.complete).toBe(true);
    expect(notices(proven)).toEqual(["red", "green"]);
  });

  it("reports the same job failing again while the history stays incomplete", async () => {
    broker.github.listing = "fails";
    await broker.complete(run(1, "failure"));
    const passed = await broker.complete(run(2, "success"));
    expect(branch(passed)?.state.status).toBe("red");

    const again = await broker.complete(run(3, "failure"));
    expect(notices(again)).toEqual(["red", "red"]);
    expect(again.pending[1]?.message).toContain(run(3, "failure").html_url);

    broker.github.listing = "ok";
    broker.github.runs = [run(4, "success"), ...broker.github.runs];
    expect(notices(await broker.reset())).toEqual(["red", "red", "green"]);
  });

  it("sends a notice without the parts GitHub refuses and keeps the stream", async () => {
    await broker.complete(run(1, "success"));

    broker.github.noticeReadsFail = true;
    const red = await broker.complete(run(2, "failure"));
    expect(notices(red)).toEqual(["red"]);
    expect(red.pending[0]?.message).toContain(run(2, "failure").html_url);
    expect(red.pending[0]?.message).toContain('"test"');

    const green = await broker.complete(run(3, "success"));
    expect(notices(green)).toEqual(["red", "green"]);
  });

  it("stops reading a truncated history until the next reconciliation", async () => {
    broker.github.listing = "truncated";
    await broker.complete(run(1, "failure"));
    for (let id = 2; id <= 8; id++) await broker.complete(run(id, "success"));
    const limited = await broker.state();
    expect(notices(limited)).toEqual(["red"]);
    expect(branch(limited)?.complete).toBe(false);
    expect(broker.github.listReads).toBe(3);
    expect(notices(await broker.reset())).toEqual(["red"]);

    broker.github.listing = "ok";
    const reconciled = await broker.reset();
    expect(branch(reconciled)?.complete).toBe(true);
    expect(notices(reconciled)).toEqual(["red", "green"]);
  });

  it("reads no history and claims nothing for a cancelled run", async () => {
    const state = await broker.complete(run(1, "cancelled"));
    expect(branch(state)).toBeUndefined();
    expect(notices(state)).toEqual([]);
    expect(broker.github.listReads).toBe(0);
  });

  it("completes a record that a receiver deploy created", async () => {
    const deployed = await broker.send("receiver_deploy", { sha: "sha-0", status: "succeeded" });
    expect(branch(deployed)?.complete).toBe(false);
    await broker.complete(run(1, "failure"));
    const green = await broker.complete(run(2, "success"));
    expect(branch(green)?.complete).toBe(true);
    expect(notices(green)).toEqual(["red", "green"]);
  });
});

/** A run of `workflow` for the commit of push number `push`. */
function ofPush(
  push: number,
  workflow: number,
  conclusion: "success" | "failure" | "running",
): CiRun {
  const finished = run(push, conclusion === "running" ? "success" : conclusion);
  return {
    ...finished,
    id: push * 10 + workflow,
    workflow_id: workflow,
    ...(conclusion === "running" ? { status: "in_progress", conclusion: null } : {}),
  };
}

describe("CI broker last green commit", () => {
  it("keeps the head and the last green commit on a late failure of an older run", async () => {
    await broker.complete(run(2, "success"));

    const late = await broker.complete(run(1, "failure"));
    expect(branch(late)).toMatchObject({ head: "sha-2", lastGreen: "sha-2" });

    await broker.complete(run(3, "failure"));
    expect(broker.github.compared).toEqual(["sha-2...sha-3"]);
  });

  it("does not take the head for green while its CI still runs at a reconciliation", async () => {
    broker.github.head = "sha-2";
    broker.github.runs = [ofPush(2, 1, "running"), ofPush(1, 1, "success")];
    expect(branch(await broker.reset())?.lastGreen).toBe("sha-1");

    broker.github.runs = [ofPush(1, 1, "success")];
    const red = await broker.complete(ofPush(2, 1, "failure"));
    expect(branch(red)?.lastGreen).toBe("sha-1");
    expect(broker.github.compared).toEqual(["sha-1...sha-2"]);
  });

  it("waits for every workflow of a commit before it takes the commit for green", async () => {
    broker.github.workflows = [1, 2];
    broker.github.head = "sha-2";
    broker.github.runs = [ofPush(1, 1, "success"), ofPush(1, 2, "success")];
    await broker.reset();

    broker.github.runs = [ofPush(2, 1, "running"), ...broker.github.runs];
    const half = await broker.complete(ofPush(2, 2, "success"));
    expect(branch(half)?.lastGreen).toBe("sha-1");
    expect(branch(await broker.reset())?.lastGreen).toBe("sha-1");

    broker.github.runs = broker.github.runs.filter((item) => item.status === "completed");
    const passed = await broker.complete(ofPush(2, 1, "success"));
    expect(branch(passed)?.lastGreen).toBe("sha-2");
  });

  it("does not take a deployed commit for green while its CI still runs", async () => {
    broker.github.head = "sha-2";
    broker.github.runs = [ofPush(1, 1, "success")];
    await broker.reset();

    broker.github.runs = [ofPush(2, 1, "running"), ...broker.github.runs];
    const deployed = await broker.send("receiver_deploy", { sha: "sha-2", status: "succeeded" });
    expect(branch(deployed)?.lastGreen).toBe("sha-1");
  });

  it("does not take the replaced version of a deploy for green when its CI failed", async () => {
    broker.github.runs = [ofPush(1, 1, "failure")];

    const deployed = await broker.send("receiver_deploy", {
      sha: "sha-2",
      previousSha: "sha-1",
      status: "failed",
    });
    expect(branch(deployed)?.lastGreen).toBeUndefined();
  });
});
