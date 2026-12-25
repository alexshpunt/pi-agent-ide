import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
import { runBroker } from "#github/broker/broker.ts";
import { runDeployClient } from "#github/broker/deploy.ts";
import type { CiGithubClient } from "#github/broker/github.ts";
import type { BrokerState } from "#github/broker/store.ts";

it.each(["failed", "skipped"] as const)(
  "persists a %s deploy for the project listener",
  async (status) => {
    const dir = await mkdtemp(join(tmpdir(), "deploy-broker-"));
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
    const executable = join(dir, "instance");
    const invalidInventory = join(dir, "invalid-inventory");
    await writeFile(
      executable,
      `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nconst invalid = fs.existsSync(${JSON.stringify(invalidInventory)});\nif (invalid && args.includes('--list')) { console.error('inventory-fixture'); console.log('broken-fixture'); process.exitCode = 2; }\nelse { console.log(JSON.stringify(args.includes('--list') ? [{part:'part1',repository:'acme/repo',checkout:'/fixture',branch:'develop'}] : [{part:'part1',status:invalid ? 'installed' : ${JSON.stringify(status)},from:'old',sha:'new',step:'step-fixture',output:'output-fixture'}])); if (!args.includes('--list') && !invalid) process.exitCode = 1; }\n`,
    );
    await chmod(executable, 0o700);
    const stateFile = join(dir, "state.json");
    const socketPath = join(dir, "broker.sock");
    let response: ServerResponse | undefined;
    const server = createServer((_request, res) => {
      response = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": connected\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server unavailable");
    const client = {
      request: async () => ({ bytes: new Uint8Array(), status: 200, contentType: "text/plain" }),
      graphql: async () => ({
        r0: { defaultBranchRef: { name: "develop", target: { oid: "old" } } },
      }),
      rest: async (_method: string, route: string) => {
        if (route.includes("/actions/workflows"))
          return { data: { total_count: 0, workflows: [] } };
        if (route.includes("/compare/"))
          return {
            data: {
              total_commits: 1,
              commits: [
                {
                  sha: "new",
                  commit: { message: "fixture" },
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
        throw new Error(`Unexpected route: ${route}`);
      },
    } as CiGithubClient;
    const abort = new AbortController();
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
    let worker: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(response).toBeDefined());
      const event = {
        seq: 1,
        delivery: "fixture",
        event: "push",
        receivedAt: "2026-01-01",
        repository: "acme/repo",
        defaultBranch: "develop",
        payload: { ref: "refs/heads/develop", before: "old", after: "new" },
      };
      response?.write(`id: 1\nevent: github\ndata: ${JSON.stringify(event)}\n\n`);
      await vi.waitFor(async () => {
        const state = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
        expect(state.seq).toBe(1);
        expect(state.deploys).toHaveLength(1);
      });
      worker = runDeployClient({ socketPath, executable, client, signal: abort.signal });
      await vi.waitFor(async () => {
        const state = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
        expect(state.deploys).toHaveLength(0);
        expect(state.pending).toHaveLength(1);
        expect(state.pending[0].kind).toBe(status === "failed" ? "red" : "skipped");
      });
      const listener = connect(socketPath);
      try {
        await once(listener, "connect");
        const lines = createInterface({ input: listener });
        const first = once(lines, "line");
        listener.write(JSON.stringify({ type: "subscribe", projects: ["p1"] }) + "\n");
        const [line] = (await first) as [string];
        const received = JSON.parse(line) as {
          id: string;
          project: string;
          message: string;
        };
        expect(received.project).toBe("p1");
        for (const value of [
          "part1",
          "new",
          "LPT-42",
          "https://example.test/pr",
          "step-fixture",
          "output-fixture",
        ])
          expect(received.message).toContain(value);
        listener.write(JSON.stringify({ type: "ack", id: received.id }) + "\n");
        await vi.waitFor(async () =>
          expect(
            (JSON.parse(await readFile(stateFile, "utf8")) as BrokerState).pending,
          ).toHaveLength(0),
        );
        await writeFile(invalidInventory, "");
        response?.write(
          `id: 2\nevent: github\ndata: ${JSON.stringify({ ...event, seq: 2, delivery: "fixture-2" })}\n\n`,
        );
        await vi.waitFor(async () => {
          const state = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
          expect(state.seq).toBe(2);
          expect(state.deploys).toHaveLength(0);
          expect(state.pending).toHaveLength(1);
          expect(state.pending[0].project).toBe(":alarms");
          expect(state.pending[0].message).toContain("broken-fixture");
          expect(state.pending[0].message).toContain("inventory-fixture");
        });
      } finally {
        listener.destroy();
      }
    } finally {
      abort.abort();
      await running;
      await worker;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
  15_000,
);
