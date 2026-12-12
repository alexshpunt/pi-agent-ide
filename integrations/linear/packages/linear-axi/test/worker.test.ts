/// <reference lib="es2024" />
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { jsonRecord } from "./fixtures/json.ts";

const workerPath = fileURLToPath(import.meta.resolve("#axi/worker.ts"));

/** A shared worker process listening on a private socket, and the clients connected to it. */
async function startWorker(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: { idleMs?: number; endpoint?: string } = {},
) {
  let { endpoint } = options;
  if (!endpoint) {
    const directory = await mkdtemp(join(tmpdir(), "linear-axi-socket-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    endpoint = join(directory, "worker.sock");
  }
  const child = spawn(
    process.execPath,
    [
      workerPath,
      "--listen",
      endpoint,
      ...(options.idleMs ? ["--idle-ms", String(options.idleMs)] : []),
    ],
    { stdio: "ignore" },
  );
  t.after(() => void child.kill());
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const clients: { end(): void }[] = [];
  t.after(() => clients.forEach((client) => client.end()));

  /** One client: its own connection, with a reply reader keyed by request id. */
  async function client() {
    const socket = await new Promise<ReturnType<typeof connect>>((resolve, reject) => {
      const attempt = (left: number) => {
        const opened = connect(endpoint);
        opened.once("connect", () => resolve(opened));
        opened.once("error", () => {
          opened.destroy();
          if (left === 0) reject(new Error("the worker did not listen"));
          else void sleep(50).then(() => attempt(left - 1));
        });
      };
      attempt(200);
    });
    const replies = new Map<number, (reply: Record<string, unknown>) => void>();
    const received: Record<string, unknown>[] = [];
    createInterface({ input: socket }).on("line", (line) => {
      const reply = jsonRecord(line);
      const { id } = reply;
      assert(typeof id === "number");
      received.push(reply);
      replies.get(id)?.(reply);
    });
    const connection = {
      received,
      closed: new Promise<void>((resolve) => socket.once("close", resolve)),
      send(message: Record<string, unknown>) {
        socket.write(JSON.stringify(message) + "\n");
      },
      reply(id: number) {
        return new Promise<Record<string, unknown>>((resolve) => replies.set(id, resolve));
      },
      end() {
        socket.destroy();
      },
    };
    clients.push(connection);
    return connection;
  }
  return { client, exited, endpoint, child };
}

async function isolatedEnv(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(tmpdir(), "linear-axi-worker-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && !name.startsWith("LINEAR_")) env[name] = value;
  return { ...env, PI_CODING_AGENT_DIR: directory, XDG_CONFIG_HOME: directory };
}

/** A Linear endpoint that accepts requests and never answers; `closed` counts dropped ones. */
async function silentEndpoint(t: { after: (fn: () => Promise<void>) => void }) {
  const state = { arrived: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>() };
  const server = createServer((request) => {
    request.on("close", () => state.closed.resolve());
    state.arrived.resolve();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  return {
    ...state,
    env: {
      LINEAR_AXI_MCP_URL: `http://127.0.0.1:${address.port}/mcp`,
      LINEAR_AXI_MCP_TOKEN: "test-token",
    },
  };
}

void test("each command runs with its own environment and reports its own exit code", async (t) => {
  const env = await isolatedEnv(t);
  const worker = await startWorker(t);
  const client = await worker.client();
  const legacy = client.reply(1);
  const selected = client.reply(2);
  const invalid = client.reply(3);
  client.send({ id: 1, args: ["auth", "epoch", "--json"], cwd: process.cwd(), env });
  client.send({
    id: 2,
    args: ["auth", "epoch", "--json"],
    cwd: process.cwd(),
    env: { ...env, LINEAR_AXI_CONNECTION_ID: "11111111-1111-4111-8111-111111111111" },
  });
  client.send({ id: 3, args: ["issues", "frobnicate"], cwd: process.cwd(), env });
  const [first, second, third] = await Promise.all([legacy, selected, invalid]);
  assert.equal(first.exitCode, 0);
  assert.equal(jsonRecord(first.stdout).state, "legacy");
  assert.equal(second.exitCode, 0);
  assert.equal(jsonRecord(second.stdout).state, "signed-out");
  assert.equal(third.exitCode, 2);
  assert(typeof third.stdout === "string");
  assert.match(third.stdout, /unknown issues command: frobnicate/);
  // A failed command does not make the worker itself fail: it still answers.
  const again = client.reply(4);
  client.send({ id: 4, args: ["auth", "epoch", "--json"], cwd: process.cwd(), env });
  assert.equal((await again).exitCode, 0);
});

void test("arguments the worker does not run are returned for a separate process", async (t) => {
  const env = await isolatedEnv(t);
  const worker = await startWorker(t);
  const client = await worker.client();
  const inputs: unknown[] = [["--version"], ["--help"], [], ["update"], ["-h"], ["nope"]];
  const replies = inputs.map((_, index) => client.reply(index + 1));
  inputs.forEach((args, index) => client.send({ id: index + 1, args, cwd: process.cwd(), env }));
  client.send({ id: 7, args: ["auth", "epoch"], cwd: process.cwd(), env: { PATH: 1 } });
  replies.push(client.reply(7));
  for (const reply of await Promise.all(replies)) assert.equal(reply.unsupported, true);
});

void test("output beyond the requested bound is not returned", async (t) => {
  const env = await isolatedEnv(t);
  const worker = await startWorker(t);
  const client = await worker.client();
  const reply = client.reply(1);
  client.send({ id: 1, args: ["issues", "frobnicate"], cwd: process.cwd(), env, maxBytes: 10 });
  assert.deepEqual(await reply, { id: 1, overflow: true });
});

void test("cancelling a command aborts its network request and drops its reply", async (t) => {
  const env = await isolatedEnv(t);
  const endpoint = await silentEndpoint(t);
  const worker = await startWorker(t);
  const client = await worker.client();
  client.send({
    id: 1,
    args: ["issues", "view", "ENG-1"],
    cwd: process.cwd(),
    env: { ...env, ...endpoint.env },
  });
  await endpoint.arrived.promise;
  client.send({ id: 1, cancel: true });
  await endpoint.closed.promise;
  assert.deepEqual(client.received, []);
});

void test("clients reuse request ids without meeting each other's commands or environment", async (t) => {
  const env = await isolatedEnv(t);
  const worker = await startWorker(t);
  const [first, second] = await Promise.all([worker.client(), worker.client()]);
  const legacy = first.reply(1);
  const signedOut = second.reply(1);
  first.send({ id: 1, args: ["auth", "epoch", "--json"], cwd: process.cwd(), env });
  second.send({
    id: 1,
    args: ["auth", "epoch", "--json"],
    cwd: process.cwd(),
    env: { ...env, LINEAR_AXI_CONNECTION_ID: "11111111-1111-4111-8111-111111111111" },
  });
  assert.equal(jsonRecord((await legacy).stdout).state, "legacy");
  assert.equal(jsonRecord((await signedOut).stdout).state, "signed-out");
  assert.equal(first.received.length, 1);
  assert.equal(second.received.length, 1);
});

void test("a client that disconnects loses its own commands and no one else's", async (t) => {
  const env = await isolatedEnv(t);
  const endpoint = await silentEndpoint(t);
  const worker = await startWorker(t);
  const [leaving, staying] = await Promise.all([worker.client(), worker.client()]);
  leaving.send({
    id: 1,
    args: ["issues", "view", "ENG-1"],
    cwd: process.cwd(),
    env: { ...env, ...endpoint.env },
  });
  await endpoint.arrived.promise;
  const answered = staying.reply(1);
  staying.send({ id: 1, args: ["auth", "epoch", "--json"], cwd: process.cwd(), env });
  leaving.end();
  // The dropped client's request is aborted, and the other client still gets its answer.
  await endpoint.closed.promise;
  assert.equal((await answered).exitCode, 0);
  const later = await worker.client();
  const reply = later.reply(1);
  later.send({ id: 1, args: ["auth", "epoch", "--json"], cwd: process.cwd(), env });
  assert.equal((await reply).exitCode, 0);
});

void test("the worker exits once it is idle and no client is connected", async (t) => {
  const worker = await startWorker(t, { idleMs: 400 });
  const client = await worker.client();
  const outcome = await Promise.race([worker.exited, sleep(1200).then(() => "running" as const)]);
  assert.equal(outcome, "running", "a connected client keeps the worker");
  client.end();
  assert.equal(await worker.exited, 0);
});

void test("started without an endpoint it serves one client over stdio, as the previous release's clients expect", async (t) => {
  const env = await isolatedEnv(t);
  const child = spawn(process.execPath, [workerPath], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => void child.kill());
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const lines = createInterface({ input: child.stdout });
  const answer = new Promise<Record<string, unknown>>((resolve) =>
    lines.once("line", (line) => resolve(jsonRecord(line))),
  );
  child.stdin.write(
    JSON.stringify({ id: 1, args: ["auth", "epoch", "--json"], cwd: process.cwd(), env }) + "\n",
  );
  assert.equal((await answer).exitCode, 0);
  child.stdin.end();
  assert.equal(await exited, 0);
});

void test("a worker that finds a live one on its endpoint leaves it serving", async (t) => {
  const env = await isolatedEnv(t);
  const first = await startWorker(t);
  await first.client();
  const second = await startWorker(t, { endpoint: first.endpoint });
  assert.equal(await second.exited, 0);
  const client = await first.client();
  const reply = client.reply(1);
  client.send({ id: 1, args: ["auth", "epoch", "--json"], cwd: process.cwd(), env });
  assert.equal((await reply).exitCode, 0);
});

void test("a worker replaces the leftover socket of one that died", async (t) => {
  const env = await isolatedEnv(t);
  const dead = await startWorker(t);
  const oldClient = await dead.client();
  const oldReply = oldClient.reply(1);
  oldClient.send({ id: 1, args: ["auth", "epoch", "--json"], cwd: process.cwd(), env });
  assert.equal((await oldReply).exitCode, 0);
  // The crash leaves the endpoint behind, not an intentionally reset client connection.
  oldClient.end();
  await oldClient.closed;
  dead.child.kill("SIGKILL");
  await dead.exited;
  const replacement = await startWorker(t, { endpoint: dead.endpoint });
  // The leftover file refuses connections until the replacement has taken its place.
  const client = await replacement.client();
  const reply = client.reply(1);
  client.send({ id: 1, args: ["auth", "epoch", "--json"], cwd: process.cwd(), env });
  assert.equal((await reply).exitCode, 0);
});
