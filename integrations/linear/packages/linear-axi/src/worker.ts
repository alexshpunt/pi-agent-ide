#!/usr/bin/env node
/**
 * Long-lived command runner shared by every Pi on a machine.
 *
 * A fresh `linear-axi` process spends about a second loading its modules before any network
 * request, and each Pi holding its own worker costs one set of loaded modules per Pi. One
 * worker per machine and backend version loads them once and runs the commands of all Pis.
 *
 *     node worker.js --listen <socket path or pipe name> [--idle-ms <milliseconds>]
 *
 * Each client opens its own connection to the socket; the endpoint is private to the user.
 * Protocol per connection: newline-delimited JSON, with request ids that belong to it.
 * - `{"id":1,"args":["issues","view","ENG-1"],"cwd":"/repo","env":{...},"maxBytes":2097152}`
 *   runs a command with exactly that working directory and environment.
 * - `{"id":1,"cancel":true}` aborts the command's network requests and drops its response.
 * - Replies are `{"id":1,"stdout":"...","exitCode":0}`, `{"id":1,"unsupported":true}` for
 *   arguments the worker does not run (the client starts `linear-axi` instead), or
 *   `{"id":1,"overflow":true}` when the output exceeds `maxBytes`.
 * A connection that closes cancels the commands it started and nothing else. The worker exits
 * once no connection is open, no command runs and `--idle-ms` (default five minutes) has
 * passed since the last activity.
 *
 * Started without `--listen`, the worker serves its one client over stdin and stdout, as
 * clients of the previous release start it, and exits when stdin closes and its commands have
 * finished. A Pi that is already running keeps working after the backend is rebuilt.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { unlinkSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { dirname, extname, join } from "node:path";
import { Readable, type Writable } from "node:stream";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isWorkerCommand, runCommand } from "./cli.ts";
import { configureNetwork } from "./lib/network.ts";
import { asRecord } from "./types.ts";

interface WorkerRequest {
  readonly id: number;
  readonly args?: unknown;
  readonly cwd?: unknown;
  readonly env?: unknown;
  readonly maxBytes?: unknown;
}

/** One client: its commands in flight and the stream their replies go to. */
interface Client {
  readonly output: Writable;
  readonly running: Map<number, AbortController>;
  /** A stdio client is the worker's only one: the worker leaves with it. */
  readonly stdio: boolean;
  closed: boolean;
}

const DEFAULT_IDLE_MS = 5 * 60_000;
const RECHECK_MS = 50;

const requestSignal = new AsyncLocalStorage<AbortSignal>();
let clients = 0;
let commands = 0;
let lastActivity = Date.now();

// Commands resolve their own executable path for display; report the CLI, not the worker.
const self = fileURLToPath(import.meta.url);
process.argv[1] = join(dirname(self), `bin${extname(self)}`);
configureNetwork();

// Every request made while a command runs carries that command's cancellation signal, so a
// cancelled command stops its remaining network steps like a terminated process would.
const originalFetch = globalThis.fetch;
globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const signal = requestSignal.getStore();
  if (!signal) return originalFetch(input, init);
  const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  return originalFetch(input, { ...init, signal: own ? AbortSignal.any([own, signal]) : signal });
};

function reply(client: Client, value: Record<string, unknown>): void {
  // A client that is gone has nobody to read its answer.
  if (!client.output.destroyed && !client.output.writableEnded)
    client.output.write(JSON.stringify(value) + "\n");
}

function environment(value: unknown): NodeJS.ProcessEnv | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const entries = Object.entries(record);
  if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string"))
    return undefined;
  return Object.fromEntries(entries);
}

/** The only client of a stdio worker is gone and its commands are done: leave. */
function finishStdio(client: Client): void {
  if (!client.stdio || !client.closed || client.running.size > 0) return;
  // The SDK records each command's error exit code globally; the worker itself succeeded.
  process.exitCode = 0;
  // Open handles of finished commands must not keep an abandoned worker alive.
  process.stdout.end(() => process.exit());
}

async function execute(client: Client, request: WorkerRequest): Promise<void> {
  const { args, cwd } = request;
  const env = environment(request.env);
  const maxBytes =
    typeof request.maxBytes === "number" && request.maxBytes > 0 ? request.maxBytes : Infinity;
  if (client.running.has(request.id) || !isWorkerCommand(args) || typeof cwd !== "string" || !env) {
    reply(client, { id: request.id, unsupported: true });
    return;
  }
  const controller = new AbortController();
  client.running.set(request.id, controller);
  commands += 1;
  const chunks: string[] = [];
  let bytes = 0;
  const output = { overflow: false };
  const stdout = {
    write(chunk: string | Uint8Array): boolean {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      bytes += Buffer.byteLength(text);
      if (bytes > maxBytes) {
        output.overflow = true;
        controller.abort(new Error("LINEAR_AXI_OUTPUT_TOO_LARGE"));
      } else chunks.push(text);
      return true;
    },
  };
  try {
    const exitCode = await requestSignal.run(controller.signal, () =>
      runCommand(args, {
        cwd,
        env,
        stdout,
        stdin: Readable.from([]),
      }),
    );
    if (output.overflow) reply(client, { id: request.id, overflow: true });
    else if (!controller.signal.aborted)
      reply(client, { id: request.id, stdout: chunks.join(""), exitCode });
  } finally {
    client.running.delete(request.id);
    commands -= 1;
    lastActivity = Date.now();
    finishStdio(client);
  }
}

/**
 * Serve one client over `input` and `output`. A client that disconnects or breaks loses its
 * own commands, never another client's; `drop` ends its connection.
 */
function serveClient(input: Readable, output: Writable, drop: () => void, stdio = false): void {
  const client: Client = { output, running: new Map(), stdio, closed: false };
  clients += 1;
  lastActivity = Date.now();
  const gone = () => {
    if (client.closed) return;
    client.closed = true;
    clients -= 1;
    lastActivity = Date.now();
    // A stdio client closes its input to say it is done; its commands still finish.
    if (!stdio)
      for (const controller of client.running.values())
        controller.abort(new Error("LINEAR_AXI_CANCELLED"));
    finishStdio(client);
  };
  input.on("error", drop);
  input.on("close", gone);
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("close", gone);
  lines.on("line", (line) => {
    lastActivity = Date.now();
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const record = asRecord(value);
    if (!record || typeof record.id !== "number" || !Number.isSafeInteger(record.id)) return;
    const { id, cancel, args, cwd, env, maxBytes } = record;
    if (cancel === true) {
      client.running.get(id)?.abort(new Error("LINEAR_AXI_CANCELLED"));
      return;
    }
    execute(client, { id, args, cwd, env, maxBytes }).catch(drop);
  });
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

/** Whether a live worker already answers on the endpoint, as opposed to a leftover file. */
function answers(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(endpoint);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

function listen(server: Server, endpoint: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

async function serveEndpoint(endpoint: string, idleMs: number): Promise<void> {
  const server = createServer((socket) => serveClient(socket, socket, () => socket.destroy()));
  try {
    await listen(server, endpoint);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") process.exit(1);
    // Another worker of this version is alive: it serves everyone. A leftover socket file of
    // a worker that died is replaced. A worker that has bound the path and does not listen yet
    // refuses a connection too, so look twice before the file is taken from it.
    if (await answers(endpoint)) process.exit(0);
    await sleep(RECHECK_MS);
    if (await answers(endpoint)) process.exit(0);
    try {
      unlinkSync(endpoint);
      await listen(server, endpoint);
    } catch {
      process.exit(1);
    }
  }
  const check = setInterval(
    () => {
      if (clients > 0 || commands > 0 || Date.now() - lastActivity < idleMs) return;
      clearInterval(check);
      // Open handles of finished commands must not keep an abandoned worker alive.
      server.close(() => process.exit(0));
    },
    Math.max(50, Math.min(idleMs / 4, 15_000)),
  );
}

const endpoint = option("--listen");
const idleMs = Number(option("--idle-ms") ?? DEFAULT_IDLE_MS);
if (!(idleMs > 0)) process.exit(2);
if (endpoint) void serveEndpoint(endpoint, idleMs);
else serveClient(process.stdin, process.stdout, () => process.exit(1), true);
