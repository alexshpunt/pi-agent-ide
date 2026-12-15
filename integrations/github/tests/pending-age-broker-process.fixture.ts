import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { runBroker } from "#github/broker/broker.ts";
import type { CiGithubClient } from "#github/broker/github.ts";

const [root, socketPath] = process.argv.slice(2);
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
let stream: ServerResponse | undefined;
const server = createServer((_req, res) => {
  stream = res;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(": connected\n\n");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
if (!address || typeof address === "string") throw new Error("server unavailable");
const abort = new AbortController();
function fixtureClient(value: unknown): CiGithubClient {
  return value as CiGithubClient;
}
const client = fixtureClient({
  graphql: async () => ({ r0: { defaultBranchRef: { name: "develop", target: { oid: "old" } } } }),
  rest: async () => ({ data: { total_count: 0, workflows: [] } }),
});
process.on("message", (command) => {
  if (command === "advance") {
    offset = 2 * 86_400_000;
    process.send?.("advanced");
  }
  if (command === "emit") {
    const event = {
      seq: 1,
      delivery: "fixture",
      event: "receiver_deploy",
      receivedAt: "2026-01-01",
      repository: "acme/repo",
      defaultBranch: "develop",
      payload: { sha: "new", status: "failed", error: "fixture failure" },
    };
    stream?.write(`id: 1\nevent: github\ndata: ${JSON.stringify(event)}\n\n`);
  }
  if (command === "stop") abort.abort();
});
const running = runBroker({
  client,
  roots: [root],
  workspace: "acme",
  stateFile: join(root, "state.json"),
  socketPath,
  url: `http://127.0.0.1:${address.port}`,
  token: "fixture",
  signal: abort.signal,
});
const timer = setInterval(() => {
  if (stream) {
    clearInterval(timer);
    process.send?.("ready");
  }
}, 10);
try {
  await running;
} finally {
  clearInterval(timer);
  server.closeAllConnections();
  server.close();
  process.disconnect();
}
