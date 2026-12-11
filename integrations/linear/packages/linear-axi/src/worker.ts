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
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { createInterface } from "node:readline";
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

/** One client: its commands in flight and the socket their replies go to. */
interface Client {
  readonly socket: Socket;
  readonly running: Map<number, AbortController>;
}

const DEFAULT_IDLE_MS = 5 * 60_000;

const requestSignal = new AsyncLocalStorage<AbortSignal>();
let clients = 0;
let commands = 0;
let lastActivity = Date.now();

// Commands resolve their own executable path for display; report the CLI, not the worker.
process.argv[1] = join(dirname(fileURLToPath(import.meta.url)), "bin.js");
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
  if (!client.socket.destroyed) client.socket.write(JSON.stringify(value) + "\n");
}

function environment(value: unknown): NodeJS.ProcessEnv | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const entries = Object.entries(record);
  if (!entries.every((entry): entry is [string, string] => typeof entry[1] === "string"))
    return undefined;
  return Object.fromEntries(entries);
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
    // The SDK records each command's error exit code globally; the worker itself succeeded.
    process.exitCode = 0;
  }
}

function serve(socket: Socket): void {
  const client: Client = { socket, running: new Map() };
  clients += 1;
  lastActivity = Date.now();
  // A client that disconnects or breaks loses its own commands, never another client's.
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    for (const controller of client.running.values())
      controller.abort(new Error("LINEAR_AXI_CANCELLED"));
    clients -= 1;
    lastActivity = Date.now();
  });
  const input = createInterface({ input: socket, crlfDelay: Infinity });
  input.on("line", (line) => {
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
    execute(client, { id, args, cwd, env, maxBytes }).catch(() => socket.destroy());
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

async function main(): Promise<void> {
  const endpoint = option("--listen");
  const idleMs = Number(option("--idle-ms") ?? DEFAULT_IDLE_MS);
  if (!endpoint || !(idleMs > 0)) process.exit(2);
  const server = createServer(serve);
  try {
    await listen(server, endpoint);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") process.exit(1);
    // Another worker of this version is alive: it serves everyone. A leftover socket file of
    // a worker that died is replaced.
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

void main();
