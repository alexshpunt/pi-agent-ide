import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { runBroker } from "#github/broker/broker.ts";
import { runDeployClient } from "#github/broker/deploy.ts";
import type { CiGithubClient } from "#github/broker/github.ts";
import type { BrokerState } from "#github/broker/store.ts";

const [root, socketPath, executable] = process.argv.slice(2);
const stateFile = join(root, "state.json");
const controller = new AbortController();
const http = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(": connected\n\n");
  const event = {
    seq: 1,
    delivery: "fixture",
    event: "push",
    receivedAt: "2026-01-01",
    repository: "acme/repo",
    defaultBranch: "develop",
    payload: { ref: "refs/heads/develop", before: "old", after: "new" },
  };
  const timer = setInterval(() => {
    if (!existsSync(join(root, "busy"))) return;
    clearInterval(timer);
    response.write(`id: 1\nevent: github\ndata: ${JSON.stringify(event)}\n\n`);
  }, 20);
  response.on("close", () => clearInterval(timer));
});
http.listen(0, "127.0.0.1");
await once(http, "listening");
const address = http.address();
if (!address || typeof address === "string") throw new Error("server unavailable");
const client = {
  request: async () => ({ status: 200, contentType: "text/plain", bytes: new Uint8Array() }),
  graphql: async () => ({ r0: { defaultBranchRef: { name: "develop", target: { oid: "old" } } } }),
  rest: async (_method: string, route: string) => {
    if (route.includes("/actions/workflows")) return { data: { total_count: 0, workflows: [] } };
    if (route.includes("/compare/"))
      return {
        data: {
          total_commits: 1,
          commits: [
            { sha: "new", commit: { message: "fixture" }, html_url: "https://example.test/commit" },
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
const running = runBroker({
  client,
  roots: [root],
  workspace: "acme",
  stateFile,
  socketPath,
  url: `http://127.0.0.1:${address.port}`,
  token: "fixture",
  signal: controller.signal,
});
const worker = runDeployClient({ socketPath, executable, client, signal: controller.signal });
let delivered = false;
let ready = false;
const monitor = setInterval(() => {
  void (async () => {
    if (!ready && existsSync(socketPath)) {
      ready = true;
      process.stdout.write("ready\n");
    }
    try {
      const state = JSON.parse(await readFile(stateFile, "utf8")) as BrokerState;
      if (!delivered && state.pending.length > 0) {
        delivered = true;
        await writeFile(join(root, "sent"), "");
      } else if (delivered && state.pending.length === 0) {
        clearInterval(monitor);
        await writeFile(join(root, "acked"), "");
      }
    } catch {
      /* broker is still starting */
    }
  })();
}, 20);
process.on("SIGTERM", () => {
  controller.abort();
  clearInterval(monitor);
});
await Promise.all([running, worker]);
http.closeAllConnections();
http.close();
