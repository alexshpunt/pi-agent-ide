import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runBroker } from "#github/broker/broker.ts";
import type { CiGithubClient } from "#github/broker/github.ts";
import type { BrokerState } from "#github/broker/store.ts";
import type { GithubEvent } from "#github/broker/transport.ts";

function fixtureClient(value: unknown): CiGithubClient {
  return value as CiGithubClient;
}

it("resolves routes once per relevant stream batch and refreshes them for the next batch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ci-route-batch-"));
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  const calls = join(dir, "git-calls");
  const stateFile = join(dir, "state.json");
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  await mkdir(repo);
  await mkdir(bin);
  execFileSync(git, ["init", "-q", repo]);
  execFileSync(git, ["-C", repo, "remote", "add", "origin", "https://github.com/acme/old.git"]);
  await writeFile(
    join(repo, ".linear-project"),
    JSON.stringify({ workspace: "acme", project: "p1" }),
  );
  // Count invocations while still executing real git against the real repository.
  await writeFile(join(bin, "git"), `#!/bin/sh\necho call >> '${calls}'\nexec '${git}' "$@"\n`);
  await chmod(join(bin, "git"), 0o755);
  await writeFile(calls, "");

  let response: ServerResponse | undefined;
  const server = createServer((_req, res) => {
    response = res;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": connected\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server unavailable");
  const client = fixtureClient({
    graphql: async () => ({
      r0: { defaultBranchRef: { name: "develop", target: { oid: "head" } } },
    }),
    rest: async () => ({ data: { total_count: 0, workflows: [] } }),
  });
  const abort = new AbortController();
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath ?? ""}`;
  const running = runBroker({
    client,
    roots: [dir],
    workspace: "acme",
    stateFile,
    socketPath: join(dir, "broker.sock"),
    url: `http://127.0.0.1:${address.port}`,
    token: "token",
    signal: abort.signal,
  });
  const event = (
    seq: number,
    event: string,
    repository: string,
    payload: unknown,
  ): GithubEvent => ({
    seq,
    delivery: `d${seq}`,
    event,
    receivedAt: "2026-01-02T00:00:00Z",
    repository,
    defaultBranch: "develop",
    payload,
  });
  const sendBatch = (...events: GithubEvent[]) => {
    if (!response) throw new Error("stream not connected");
    response.write(
      events
        .map((item) => `id: ${item.seq}\nevent: github\ndata: ${JSON.stringify(item)}\n\n`)
        .join(""),
    );
  };
  const stateAt = async (seq: number) => {
    return vi.waitFor(async () => {
      const state = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
      expect(state.seq).toBe(seq);
      return state;
    });
  };
  const callCount = async () =>
    (await readFile(calls, "utf8")).trim().split("\n").filter(Boolean).length;

  try {
    await vi.waitFor(async () => {
      const state = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
      expect(state.branches["acme/old"]).toBeDefined();
    });
    const startupCalls = await callCount();

    sendBatch(event(1, "push", "acme/old", { ref: "refs/heads/develop", after: "abc" }));
    const afterPush = await stateAt(1);
    expect(afterPush.deploys?.map((item) => item.seq)).toContain(1);
    expect(await callCount()).toBe(startupCalls);

    sendBatch(
      event(2, "receiver_deploy", "acme/old", { status: "failed", sha: "old-red" }),
      event(3, "workflow_run", "acme/old", { action: "requested" }),
      event(4, "receiver_deploy", "acme/old", { status: "failed", sha: "old-red-2" }),
    );
    const first = await stateAt(4);
    expect(await callCount()).toBe(startupCalls + 1);
    expect(first.pending).toEqual(
      expect.arrayContaining([expect.objectContaining({ project: "p1", repository: "acme/old" })]),
    );
    expect(first.branches["acme/old"]?.head).toBe("old-red-2");

    execFileSync(git, [
      "-C",
      repo,
      "remote",
      "set-url",
      "origin",
      "https://github.com/acme/new.git",
    ]);
    await writeFile(
      join(repo, ".linear-project"),
      JSON.stringify({ workspace: "acme", project: "p2" }),
    );
    sendBatch(
      event(5, "receiver_deploy", "acme/old", { status: "failed", sha: "stale" }),
      event(6, "receiver_deploy", "acme/new", { status: "failed", sha: "new-red" }),
    );
    const second = await stateAt(6);
    expect(await callCount()).toBe(startupCalls + 2);
    expect(second.branches["acme/old"]?.head).toBe("old-red-2");
    expect(second.branches["acme/new"]?.head).toBe("new-red");
    expect(second.pending).toEqual(
      expect.arrayContaining([expect.objectContaining({ project: "p2", repository: "acme/new" })]),
    );
  } finally {
    abort.abort();
    await running;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
