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

/** GitHub as the broker reads it: workflows and their runs, with a switchable listing. */
function fakeGithub() {
  const github = {
    runs: [] as CiRun[],
    workflows: [1],
    listing: "ok" as "ok" | "fails" | "truncated",
    listReads: 0,
    /** Job logs have expired and the commit comparison is refused. */
    noticeReadsFail: false,
  };
  const client = fixtureClient({
    graphql: async () => ({
      r0: { defaultBranchRef: { name: "develop", target: { oid: "head" } } },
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
        if (github.noticeReadsFail) throw new Error("fixture: comparison refused");
        return { data: { total_commits: 0, commits: [] } };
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
const branch = (state: BrokerState) => state.branches["acme/repo"];

describe("CI broker history of a repository bound after its start", () => {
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
