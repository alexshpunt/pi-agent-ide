import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test, vi } from "vitest";
import { runBroker } from "#github/broker/broker.ts";
import type { CiGithubClient } from "#github/broker/github.ts";
import type { BrokerState } from "#github/broker/store.ts";
import { currentIde } from "./fixtures/current-ide.ts";
import { githubPackageRoot } from "./fixtures/package-root.ts";

const SHA = "a".repeat(40);
const runUrl = (id: number) => `https://github.com/acme/repo/actions/runs/${id}`;
const commit = `github://acme/repo/commits/${SHA}/ci-notice`;
const single = "github://acme/repo/actions/runs/2/ci-notice";

function fixtureClient(value: unknown): CiGithubClient {
  return value as CiGithubClient;
}

const run = (id: number, status: string) => ({
  id,
  run_attempt: 1,
  name: `workflow-${id}`,
  head_sha: SHA,
  head_branch: "main",
  head_repository: { full_name: "acme/repo" },
  status,
  conclusion: status === "completed" ? "success" : null,
  updated_at: "2026-01-01T00:00:00Z",
  html_url: runUrl(id),
});

test.runIf(process.platform !== "win32")(
  "real Pi requests, reads and cancels a CI notice and is woken by its message",
  async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const tmp = path.join(githubPackageRoot, ".tmp");
    await mkdir(tmp, { recursive: true });
    const cwd = await mkdtemp(path.join(tmp, "ci-notices-"));
    // Unix socket path lengths are limited; keep it independent of the checkout path.
    const socketDir = await mkdtemp(path.join("/tmp", "pi-ci-"));
    const socketPath = path.join(socketDir, "broker.sock");
    const stateFile = path.join(socketDir, "state.json");
    let connected = false;
    const receiver = createServer((_request, response) => {
      connected = true;
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "x-workflow-run-branches": "all",
      });
      response.write(": connected\n\n");
    });
    receiver.listen(0, "127.0.0.1");
    await once(receiver, "listening");
    const address = receiver.address();
    if (!address || typeof address === "string") throw new Error("server unavailable");
    const abort = new AbortController();
    const broker = runBroker({
      client: fixtureClient({
        graphql: async () => ({}),
        rest: async (_method: string, route: string) => {
          if (route.startsWith("/installation/repositories"))
            return { data: { repositories: [{ full_name: "acme/repo", default_branch: "main" }] } };
          if (route.includes("/actions/runs?head_sha="))
            return { data: { workflow_runs: [run(1, "completed")] } };
          if (route.endsWith("/actions/runs/2")) return { data: run(2, "in_progress") };
          throw new Error(`Unexpected route ${route}`);
        },
      }),
      roots: [cwd],
      workspace: "acme",
      stateFile,
      socketPath,
      url: `http://127.0.0.1:${address.port}`,
      token: "token",
      signal: abort.signal,
    });
    const probe = path.join(cwd, "probe.ts");
    // A first turn makes the listener ready; the items are what a manager would see as pending.
    await writeFile(
      probe,
      `import { appendFileSync } from "node:fs";
      export default (pi) => {
        let first = true;
        pi.on("agent_end", () => {
          if (!first) return;
          first = false;
          pi.sendUserMessage("Request the notices.", { deliverAs: "followUp" });
        });
        pi.on("tool_result", (event) => {
          if (event.toolName !== "bash") return;
          const items = [];
          pi.events.emit("agent:pending-work", { version: 1, add: (item) => items.push(item) });
          appendFileSync(${JSON.stringify(path.join(cwd, "pending.jsonl"))}, JSON.stringify(items) + "\\n");
        });
      };\n`,
    );
    try {
      await vi.waitFor(() => expect(connected).toBe(true));
      const ide = await currentIde();
      const call = (id: string, name: string, args: Record<string, unknown>) =>
        assistantMessage([toolCall({ id, name, arguments: args })], { stopReason: "toolUse" });
      const result = await new PiIntegrationTest({
        testName: "ci-notices",
        artifactsDir: testArtifactsDir(import.meta.filename),
        cwd,
        transport: "rpc",
        isolateUserResources: true,
        // No GitHub connection of this machine is visible: a CI notice needs none.
        environment: {
          PI_GITHUB_BROKER_SOCKET: socketPath,
          HOME: path.join(cwd, "home"),
          PI_GITHUB_CONFIG_DIR: path.join(cwd, "home", "github"),
          PI_CLANKER_CONFIG: path.join(cwd, "home", "no-github-app.json"),
        },
        extensions: [probe, ide.extension, path.join(githubPackageRoot, "src/index.ts")],
        tools: ["read", "write", "delete", "bash"],
        timeoutMs: 30_000,
        conversation: [
          assistantMessage([text("Ready.")]),
          call("single", "write", { path: single, content: "" }),
          call("read-open", "read", { path: single }),
          call("cancel", "delete", { path: single }),
          call("read-none", "read", { path: single }),
          call("request", "write", { path: commit, content: "" }),
          // The finished run's message arrives while this turn still runs.
          call("busy", "bash", { command: "sleep 2" }),
          assistantMessage([text("Requested.")]),
          assistantMessage([text("CI message handled.")]),
        ],
      }).run("Start.");

      for (const id of ["single", "read-open", "cancel", "read-none", "request"])
        expect(getToolExecution(result, id).isError, getToolResultText(result, id)).toBe(false);
      expect(getToolResultText(result, "read-open")).toContain(runUrl(2));
      expect(getToolResultText(result, "read-none")).not.toContain(runUrl(2));
      const state = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
      expect(state.requests?.map((request) => request.ref)).toEqual([SHA]);
      // Delivered once, into the session that asked, and acknowledged.
      expect(state.pending).toEqual([]);
      const delivered = JSON.stringify(result);
      expect(delivered).toContain(`CI finished, success: acme/repo commit ${SHA}`);
      const items = (await readFile(path.join(cwd, "pending.jsonl"), "utf8")).trim().split("\n");
      expect(JSON.parse(items.at(-1) ?? "[]")).toMatchObject([
        { kind: "ci notice", state: "waiting", summary: "acme/repo aaaaaaa" },
      ]);
    } finally {
      abort.abort();
      await broker;
      receiver.closeAllConnections();
      receiver.close();
      await rm(cwd, { recursive: true, force: true });
      await rm(socketDir, { recursive: true, force: true });
    }
  },
  60_000,
);
