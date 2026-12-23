import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { runBroker } from "#github/broker/broker.ts";
import type { CiGithubClient } from "#github/broker/github.ts";

// An isolated broker with a silent local receiver and no repositories:
//   node project-notice-broker-process.fixture.ts <state directory> <socket path>
// It prints "ready" once the socket accepts connections and stops on SIGINT or SIGTERM.
const [stateDirectory, socketPath] = process.argv.slice(2);
const receiver = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(": connected\n\n");
});
receiver.listen(0, "127.0.0.1");
await once(receiver, "listening");
const address = receiver.address();
if (!address || typeof address === "string") throw new Error("server unavailable");

// A test moves the broker's clock by an offset over IPC.
let clockOffset = 0;
process.on("message", (offset) => {
  clockOffset = Number(offset);
  process.send?.("moved");
});

function noGithub(value: unknown): CiGithubClient {
  return value as CiGithubClient;
}
const controller = new AbortController();
const stop = () => controller.abort();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
const running = runBroker({
  client: noGithub({}),
  roots: [],
  workspace: "fixture",
  stateFile: join(stateDirectory, "state.json"),
  socketPath,
  url: `http://127.0.0.1:${address.port}`,
  token: "fixture",
  signal: controller.signal,
  now: () => Date.now() + clockOffset,
});
const ready = setInterval(() => {
  if (!existsSync(socketPath)) return;
  clearInterval(ready);
  process.stdout.write("ready\n");
}, 10);
try {
  await running;
} finally {
  clearInterval(ready);
  receiver.closeAllConnections();
  receiver.close();
  if (process.connected) process.disconnect();
}
