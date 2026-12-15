import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runBroker } from "#github/broker/broker.ts";
import type { CiGithubClient } from "#github/broker/github.ts";
import type { BrokerState } from "#github/broker/store.ts";

function fixtureClient(value: unknown): CiGithubClient {
  return value as CiGithubClient;
}

it("retains one red across duplicate events and delivers it when a project listener connects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ci-broker-"));
  const repo = join(dir, "repo");
  await mkdir(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/acme/repo.git"]);
  await writeFile(
    join(repo, ".linear-project"),
    JSON.stringify({ workspace: "acme", project: "p1" }),
  );
  const socketPath = join(dir, "broker.sock");
  const stateFile = join(dir, "state.json");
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
  const green = {
    id: 1,
    run_attempt: 1,
    workflow_id: 1,
    name: "CI",
    head_sha: "green",
    head_branch: "develop",
    event: "push",
    status: "completed",
    conclusion: "success",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    html_url: "https://github.com/acme/repo/actions/runs/1",
  };
  const red = {
    ...green,
    id: 2,
    head_sha: "red",
    conclusion: "failure",
    created_at: "2026-01-02T00:00:00Z",
    html_url: "https://github.com/acme/repo/actions/runs/2",
  };
  const client = fixtureClient({
    graphql: async () => ({
      r0: { defaultBranchRef: { name: "develop", target: { oid: "green" } } },
    }),
    rest: async (_method: string, route: string) => {
      if (route.includes("/actions/workflows") && !route.includes("/runs"))
        return { data: { total_count: 1, workflows: [{ id: 1, state: "active" }] } };
      if (route.includes("/actions/") && route.includes("/runs?"))
        return { data: { total_count: 1, workflow_runs: [green] } };
      if (route.includes("/jobs?"))
        return {
          data: {
            jobs: [
              {
                id: 20,
                name: "test",
                conclusion: "failure",
                steps: [{ name: "tests", conclusion: "failure", number: 1 }],
              },
            ],
          },
        };
      if (route.includes("/compare/"))
        return {
          data: {
            total_commits: 1,
            commits: [
              {
                sha: "red",
                commit: { message: "change" },
                html_url: "https://example.test/commit",
              },
            ],
          },
        };
      if (route.includes("/pulls?"))
        return {
          data: [
            {
              number: 12,
              title: "LPT-42 fixture",
              html_url: "https://example.test/pr",
              head: { ref: "lpt-42" },
              merged_at: "2026-01-01",
            },
          ],
        };
      throw new Error(`Unexpected route ${route}`);
    },
    request: async () => ({ bytes: new TextEncoder().encode("##[error]fixture failure") }),
  });
  const abort = new AbortController();
  const logs: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  const running = runBroker({
    client,
    roots: [dir],
    workspace: "acme",
    stateFile,
    socketPath,
    url: `http://127.0.0.1:${address.port}`,
    token: "token",
    signal: abort.signal,
  });
  const send = (seq: number, run = red) => {
    const event = {
      seq,
      delivery: `d${seq}`,
      event: "workflow_run",
      receivedAt: "2026-01-02T00:00:00Z",
      repository: "acme/repo",
      defaultBranch: "develop",
      payload: { action: "completed", workflow_run: run },
    };
    response?.write(`id: ${seq}\nevent: github\ndata: ${JSON.stringify(event)}\n\n`);
  };
  try {
    await vi.waitFor(async () => {
      const data = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
      expect(data.branches["acme/repo"]?.state.status).toBe("green");
    });
    send(1);
    send(2);
    await vi.waitFor(async () => {
      const data = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
      expect(data.seq).toBe(2);
      expect(data.pending).toHaveLength(1);
    });
    await vi.waitFor(() => {
      const redLogs = logs.filter((line) => line.includes("head=red"));
      expect(redLogs).toHaveLength(1);
      expect(redLogs[0]).toContain("seq=1");
      expect(redLogs[0]).toContain("repo=acme/repo");
      expect(redLogs[0]).toContain("branch=develop");
      expect(redLogs[0]).toContain("status=red");
    });
    const socket = connect(socketPath);
    try {
      await once(socket, "connect");
      socket.write(JSON.stringify({ type: "subscribe", projects: ["p1"] }) + "\n");
      const chunk = await new Promise<string>((resolve) =>
        socket.once("data", (value: Buffer) => resolve(value.toString())),
      );
      const message = JSON.parse(chunk.trim()) as {
        id: string;
        type: string;
        project: string;
        message: string;
      };
      expect(message).toMatchObject({ type: "ci", project: "p1" });
      expect(message.message).toContain("LPT-42");
      expect(message.message).toContain("fixture failure");
      socket.write(JSON.stringify({ type: "ack", id: message.id }) + "\n");
      await vi.waitFor(async () => {
        const data = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
        expect(data.pending).toHaveLength(0);
      });
      const next = new Promise<string>((resolve) =>
        socket.once("data", (value: Buffer) => resolve(value.toString())),
      );
      send(3, { ...green, id: 3, head_sha: "fixed", created_at: "2026-01-03T00:00:00Z" });
      const restored = JSON.parse((await next).trim()) as { message: string; id: string };
      expect(restored.message).toContain("LPT-42");
      expect(restored.message).toContain("green");
      await vi.waitFor(() => {
        const fixedLogs = logs.filter((line) => line.includes("head=fixed"));
        expect(fixedLogs).toHaveLength(1);
        expect(fixedLogs[0]).toContain("seq=3");
        expect(fixedLogs[0]).toContain("repo=acme/repo");
        expect(fixedLogs[0]).toContain("branch=develop");
        expect(fixedLogs[0]).toContain("status=green");
      });
      socket.write(JSON.stringify({ type: "ack", id: restored.id }) + "\n");
    } finally {
      socket.destroy();
    }
    const deploy = {
      seq: 4,
      delivery: "d4",
      event: "receiver_deploy",
      receivedAt: "2026-01-03T00:00:00Z",
      repository: "acme/repo",
      defaultBranch: "develop",
      payload: { sha: "deployed", status: "succeeded" },
    };
    response?.write(`id: 4\nevent: github\ndata: ${JSON.stringify(deploy)}\n\n`);
    await vi.waitFor(() => {
      const deployLogs = logs.filter((line) => line.includes("head=deployed"));
      expect(deployLogs).toHaveLength(1);
      expect(deployLogs[0]).toContain("seq=4");
      expect(deployLogs[0]).toContain("repo=acme/repo");
      expect(deployLogs[0]).toContain("branch=develop");
      expect(deployLogs[0]).toContain("status=green");
    });
    const push = {
      seq: 5,
      delivery: "d5",
      event: "push",
      receivedAt: "2026-01-03T00:00:00Z",
      repository: "acme/repo",
      defaultBranch: "develop",
      payload: { ref: "refs/heads/develop", before: "old-sha", after: "new-sha" },
    };
    response?.write(`id: 5\nevent: github\ndata: ${JSON.stringify(push)}\n\n`);
    await vi.waitFor(() => {
      const pushLogs = logs.filter((line) => line.includes("old-sha→new-sha"));
      expect(pushLogs).toHaveLength(1);
      expect(pushLogs[0]).toContain("seq=5");
      expect(pushLogs[0]).toContain("repo=acme/repo");
      expect(pushLogs[0]).toContain("branch=develop");
    });
  } finally {
    abort.abort();
    await running;
    log.mockRestore();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
