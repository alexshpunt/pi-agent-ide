import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import {
  assistantMessage,
  getToolExecution,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";
import { githubPackageRoot } from "./fixtures/package-root.ts";

// The broker runs in another process so it can observe the live Pi session even while
// the test runner is waiting for Pi. It records the session as it exists at ACK time.
const broker = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const [socketPath, cwd, sessions] = process.argv.slice(1);
const log = (value) => fs.appendFileSync(path.join(cwd, 'broker.jsonl'), JSON.stringify(value) + '\n');
const server = net.createServer((socket) => {
  let input = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    input += chunk;
    for (let end; (end = input.indexOf('\n')) !== -1;) {
      const message = JSON.parse(input.slice(0, end));
      input = input.slice(end + 1);
      if (message.type === 'subscribe') {
        log(message);
        const timer = setInterval(() => {
          if (!fs.existsSync(path.join(cwd, 'busy'))) return;
          clearInterval(timer);
          const event = JSON.stringify({ type: 'ci', id: 'ci-42', project: 'project-1', message: 'CI event fixture' }) + '\n';
          socket.write(event + event);
          fs.writeFileSync(path.join(cwd, 'sent'), '');
        }, 10);
        socket.on('close', () => clearInterval(timer));
      } else if (message.type === 'ack') {
        const entries = fs.readdirSync(sessions).filter((file) => file.endsWith('.jsonl'))
          .flatMap((file) => fs.readFileSync(path.join(sessions, file), 'utf8').split('\n'))
          .filter(Boolean).map((line) => JSON.parse(line));
        log({ ...message, persisted: entries.filter((entry) => entry.type === 'custom_message' && entry.customType === 'github-ci-broker' && entry.details?.id === message.id).length });
        fs.writeFileSync(path.join(cwd, 'acked'), '');
      }
    }
  });
});
server.listen(socketPath, () => process.stdout.write('ready\n'));
`;

test.runIf(process.platform !== "win32")(
  "a no-session RPC startup probe does not consume pending alarms",
  async () => {
    const dir = await mkdtemp(path.join("/tmp", "ci-probe-"));
    const socketPath = path.join(dir, "broker.sock");
    let subscriptions = 0;
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("data", () => {
        subscriptions++;
        socket.write(
          `${JSON.stringify({ type: "ci", id: "pending", project: ":alarms", message: "fixture alarm" })}\n`,
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const extension = path.join(dir, "listener.ts");
    const listener = path.join(githubPackageRoot, "src/broker/listener.ts");
    await writeFile(path.join(dir, ".linear-project"), JSON.stringify({ listen: ["alarms"] }));
    const loaded = path.join(dir, "listener-loaded");
    await writeFile(
      extension,
      `import { writeFileSync } from "node:fs"; import { connectCiListener } from ${JSON.stringify(listener)}; export default (pi) => { writeFileSync(${JSON.stringify(loaded)}, "loaded"); connectCiListener(pi, { restore() {}, done() {} }); };\n`,
    );
    const cli = path.join(
      path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
      "bundle/cli.js",
    );
    const child = spawn(
      process.execPath,
      [
        cli,
        "--mode",
        "rpc",
        "--no-session",
        "--no-extensions",
        "--extension",
        extension,
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: path.join(dir, "agent"),
          PI_GITHUB_BROKER_SOCKET: socketPath,
          PI_HERDR_RPC_OWNER: String(process.pid),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    try {
      child.stdin.write(`${JSON.stringify({ id: "probe", type: "get_state" })}\n`);
      let output = "";
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("RPC probe did not become ready")), 15_000);
        child.once("exit", (code) =>
          reject(new Error(`RPC probe exited before readiness: ${code}`)),
        );
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          for (const line of output.split("\n").slice(0, -1)) {
            const message = JSON.parse(line) as { id?: string; type?: string; success?: boolean };
            if (message.id === "probe" && message.type === "response" && message.success) {
              clearTimeout(timer);
              resolve();
              return;
            }
          }
        });
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await readFile(loaded, "utf8")).toBe("loaded");
      expect(subscriptions).toBe(0);
      expect(
        output
          .trim()
          .split("\n")
          .map((line) => (JSON.parse(line) as { type: string }).type),
      ).toEqual(["response"]);
    } finally {
      child.kill();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
  20_000,
);

test.runIf(process.platform !== "win32")(
  "real Pi defers busy CI delivery and ACK until the message is persisted",
  async () => {
    const tmp = path.join(githubPackageRoot, ".tmp");
    await mkdir(tmp, { recursive: true });
    const cwd = await mkdtemp(path.join(tmp, "ci-listener-"));
    const artifactsDir = testArtifactsDir(import.meta.filename);
    const sessions = path.join(artifactsDir, "ci-listener-busy", ".runtime", "session");
    // Unix socket path lengths are limited; keep it independent of the checkout path.
    const socketDir = await mkdtemp(path.join("/tmp", "pi-ci-"));
    const socket = path.join(socketDir, "broker.sock");
    await writeFile(
      path.join(cwd, ".linear-project"),
      JSON.stringify({ project: "project-1", listen: ["ci"] }),
    );
    const ownerExtension = path.join(cwd, "herdr-owner.ts");
    await writeFile(
      ownerExtension,
      `export default (pi) => {
        process.env.PI_HERDR_RPC_OWNER = String(process.ppid);
        let first = true;
        pi.on("agent_end", () => {
          if (!first) return;
          first = false;
          pi.sendUserMessage("Run the busy operation.", { deliverAs: "followUp" });
        });
      };\n`,
    );
    const child = spawn(process.execPath, ["-e", broker, socket, cwd, sessions], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    try {
      await once(child.stdout, "data");
      const ide = await currentIde();
      const result = await new PiIntegrationTest({
        testName: "ci-listener-busy",
        artifactsDir,
        cwd,
        transport: "rpc",
        isolateUserResources: true,
        environment: { PI_GITHUB_BROKER_SOCKET: socket },
        extensions: [ownerExtension, ide.extension, path.join(githubPackageRoot, "src/index.ts")],
        tools: ["bash"],
        timeoutMs: 30_000,
        conversation: [
          // Finish a real initial turn so the listener is ready before the busy operation.
          assistantMessage([text("Ready.")]),
          assistantMessage(
            [
              toolCall({
                id: "busy",
                name: "bash",
                arguments: {
                  command:
                    "touch busy; for i in $(seq 1 200); do [ -f sent ] && break; sleep 0.05; done; test -f sent || exit 1; sleep 0.3; test ! -f acked",
                },
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("Original turn complete.")]),
          assistantMessage(
            [
              toolCall({
                id: "wait-ack",
                name: "bash",
                arguments: {
                  command:
                    "for i in $(seq 1 200); do [ -f acked ] && exit 0; sleep 0.05; done; exit 1",
                },
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("CI follow-up complete.")]),
        ],
      }).run("Run the busy operation.");
      expect(getToolExecution(result, "busy").isError).toBe(false);
      expect(getToolExecution(result, "wait-ack").isError).toBe(false);
      const records = (await readFile(path.join(cwd, "broker.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string });
      expect(records).toContainEqual(
        expect.objectContaining({ type: "subscribe", projects: ["project-1"] }),
      );
      expect(records.filter((entry) => entry.type === "ack")).toEqual([
        { type: "ack", id: "ci-42", persisted: 1 },
      ]);
    } finally {
      child.kill();
      await rm(cwd, { recursive: true, force: true });
      await rm(socketDir, { recursive: true, force: true });
    }
  },
  45_000,
);
