import { spawn } from "node:child_process";
import { connect, type Socket } from "node:net";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { workerDirectory, workerEndpoint } from "./axi-worker-endpoint.ts";
import { NODE_SCRIPT } from "./backend.mjs";

/**
 * Client for the backend's shared worker script, which runs AXI commands in one process.
 *
 * Starting `linear-axi` costs about a second of module loading per command, and one typed
 * Write runs several commands. One worker per machine and backend version keeps the modules
 * loaded for every Pi: a Pi connects to the worker's private local socket and starts the
 * worker only when none answers. The worker outlives the Pi that started it and exits on its
 * own when no one has used it for a while. Backends without a worker script, such as test
 * doubles, keep the one-process-per-command path: every function here returns `undefined`
 * for them.
 */

/** Output of one command that ran to completion in the worker. */
export interface AxiWorkerOutput {
  readonly stdout: string;
  readonly exitCode: number;
}

export interface AxiWorkerOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/** The command's output exceeded `maxBytes`; the worker stopped it. */
export const AXI_WORKER_OUTPUT_TOO_LARGE = "LINEAR_AXI_OUTPUT_TOO_LARGE";

interface Pending {
  readonly resolve: (value: AxiWorkerOutput | undefined) => void;
  readonly reject: (error: unknown) => void;
}

interface WorkerScript {
  readonly path: string;
  readonly version: string;
}

/** A Pi drops its connection after this long without commands; the worker outlives it. */
const CONNECTION_IDLE_MS = 60_000;
const STARTUP_MS = 10_000;
const RETRY_MS = 50;
/** How long a worker that exited can still have a winner answering on the endpoint. */
const EXIT_GRACE_MS = 1000;
/** After a start that failed, commands skip the worker for this long and run on their own. */
const UNAVAILABLE_MS = 60_000;
const unavailable = new Map<string, number>();
const connections = new Map<string, Connection>();
const starting = new Map<string, Promise<Connection | undefined>>();

/** This Pi's connection to the machine's worker; request ids belong to it. */
class Connection {
  private readonly pending = new Map<number, Pending>();
  private next = 1;
  private buffer = "";
  private idle?: NodeJS.Timeout;
  private stopped = false;

  private readonly endpoint: string;
  private readonly socket: Socket;

  constructor(endpoint: string, socket: Socket) {
    this.endpoint = endpoint;
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.receive(chunk));
    socket.on("error", () => this.fail());
    socket.on("close", () => this.fail());
    this.release();
  }

  get usable(): boolean {
    return !this.stopped;
  }

  run(
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    options: AxiWorkerOptions,
  ): Promise<AxiWorkerOutput | undefined> {
    const { signal, timeoutMs, maxBytes } = options;
    signal?.throwIfAborted();
    const id = this.next++;
    return new Promise<AxiWorkerOutput | undefined>((resolve, reject) => {
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.pending.delete(id);
        this.release();
      };
      const cancel = (error: unknown) => {
        settle();
        this.send({ id, cancel: true });
        reject(error);
      };
      const abort = () => cancel(signal?.reason);
      const timer = setTimeout(() => cancel(new Error("LINEAR_AXI_TIMEOUT")), timeoutMs);
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          settle();
          resolve(value);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      });
      this.hold();
      this.send({ id, args, cwd, env, maxBytes });
    });
  }

  /** Close this Pi's side; the worker stays for the others and drops what this Pi started. */
  close(): void {
    this.drop();
    this.socket.destroy();
  }

  private send(message: Record<string, unknown>): void {
    if (this.stopped) return;
    this.socket.write(JSON.stringify(message) + "\n");
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    // A JSON-escaped reply can be several times longer than the command's output bound.
    if (this.buffer.length > 64 * 1024 * 1024) return this.fail(true);
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      let reply: unknown;
      try {
        reply = JSON.parse(line);
      } catch {
        return this.fail(true);
      }
      if (
        typeof reply !== "object" ||
        reply === null ||
        !("id" in reply) ||
        typeof reply.id !== "number" ||
        !Number.isInteger(reply.id)
      )
        return this.fail(true);
      const pending = this.pending.get(reply.id);
      if (!pending) continue;
      if ("unsupported" in reply && reply.unsupported === true) pending.resolve(undefined);
      else if ("overflow" in reply && reply.overflow === true)
        pending.reject(new Error(AXI_WORKER_OUTPUT_TOO_LARGE));
      else if (
        "stdout" in reply &&
        typeof reply.stdout === "string" &&
        "exitCode" in reply &&
        typeof reply.exitCode === "number" &&
        Number.isInteger(reply.exitCode)
      )
        pending.resolve({ stdout: reply.stdout, exitCode: reply.exitCode });
      else return this.fail(true);
    }
  }

  /** A worker that goes away or breaks the protocol fails every command it still owed. */
  private fail(destroy = false): void {
    this.drop();
    if (destroy) this.socket.destroy();
    for (const pending of [...this.pending.values()])
      pending.reject(new Error("LINEAR_AXI_FAILED"));
  }

  private drop(): void {
    if (connections.get(this.endpoint) === this) connections.delete(this.endpoint);
    clearTimeout(this.idle);
    this.stopped = true;
  }

  /** Keep Pi's event loop alive only while a command is in flight. */
  private hold(): void {
    clearTimeout(this.idle);
    this.socket.ref();
  }

  private release(): void {
    if (this.pending.size > 0 || this.stopped) return;
    this.socket.unref();
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), CONNECTION_IDLE_MS);
    this.idle.unref();
  }
}

/**
 * The version of the code a worker script runs. A build is one file. Run from source, the worker
 * loads the modules beside it and reads the package manifest, so a change of any of them is
 * another version. Stats only: every command of every Pi computes it.
 */
async function codeVersion(script: string): Promise<string> {
  let files = [script];
  if (path.extname(script) === ".ts") {
    const source = path.dirname(script);
    const entries = await readdir(source, { recursive: true, withFileTypes: true });
    files = entries
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name));
    files.push(path.join(path.dirname(source), "package.json"));
  }
  const versions = await Promise.all(
    files.sort().map(async (file) => {
      const info = await stat(file);
      return `${file}:${info.mtimeMs}:${info.size}`;
    }),
  );
  return versions.join("\n");
}

/** The backend's worker script and its code version, when the backend ships one. */
async function workerScript(executable: string): Promise<WorkerScript | undefined> {
  if (!NODE_SCRIPT.test(executable)) return undefined;
  const script = path.join(path.dirname(executable), `worker${path.extname(executable)}`);
  try {
    if (!(await stat(script)).isFile()) return undefined;
    return { path: script, version: await codeVersion(script) };
  } catch {
    return undefined;
  }
}

function tryConnect(endpoint: string): Promise<Socket | undefined> {
  return new Promise((resolve) => {
    const socket = connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", () => {
      socket.destroy();
      resolve(undefined);
    });
  });
}

/**
 * A socket to the worker of this endpoint, starting the worker when none answers. Resolves
 * `undefined` when none came up in time or the worker's process refused to run.
 */
async function reachWorker(endpoint: string, script: WorkerScript): Promise<Socket | undefined> {
  const first = await tryConnect(endpoint);
  if (first) return first;
  const environment = { ...process.env };
  delete environment.LINEAR_AXI_AUTH_EPOCH;
  delete environment.LINEAR_AXI_CONNECTION_ID;
  // Run from source, a start strips the types of every module, which Node's compile cache keeps
  // for the next one. The cache holds code this user runs, so it lives in the private directory.
  const directory = await workerDirectory();
  if (directory) environment.NODE_COMPILE_CACHE ??= path.join(directory, "compile-cache");
  // The worker belongs to the machine, not to this Pi: its own session, no inherited pipes.
  // stderr is discarded like the one-shot path: it may contain a credential.
  const child = spawn(process.execPath, [script.path, "--listen", endpoint], {
    cwd: path.dirname(script.path),
    env: environment,
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  });
  // A worker that exits right away either lost the start to another Pi's worker, which is
  // answering already, or cannot run here, such as a backend of another protocol version.
  const start: { endedAt?: number } = {};
  child.on("error", () => (start.endedAt ??= Date.now()));
  child.on("exit", () => (start.endedAt ??= Date.now()));
  child.unref();
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    if (start.endedAt !== undefined && Date.now() - start.endedAt > EXIT_GRACE_MS) break;
    await sleep(RETRY_MS);
    const socket = await tryConnect(endpoint);
    if (socket) return socket;
  }
  return undefined;
}

/** The caller's own abort ends its wait, not the start that other commands wait for too. */
function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function connection(
  endpoint: string,
  script: WorkerScript,
  signal: AbortSignal | undefined,
): Promise<Connection | undefined> {
  const existing = connections.get(endpoint);
  if (existing?.usable) return existing;
  const failedAt = unavailable.get(endpoint);
  if (failedAt !== undefined && Date.now() - failedAt < UNAVAILABLE_MS) return undefined;
  // Commands of one Pi that arrive together start the worker once.
  let attempt = starting.get(endpoint);
  if (!attempt) {
    attempt = reachWorker(endpoint, script)
      .then((socket) => {
        if (!socket) {
          unavailable.set(endpoint, Date.now());
          return undefined;
        }
        const opened = new Connection(endpoint, socket);
        connections.set(endpoint, opened);
        return opened;
      })
      .finally(() => starting.delete(endpoint));
    starting.set(endpoint, attempt);
  }
  return unlessAborted(attempt, signal);
}

/**
 * Run one AXI command in the machine's worker. Resolves `undefined` when the backend has no
 * worker, none can be reached or the worker does not run these arguments; the caller then
 * starts the CLI itself. Rejects with `LINEAR_AXI_TIMEOUT`, the abort reason,
 * `AXI_WORKER_OUTPUT_TOO_LARGE`, or `LINEAR_AXI_FAILED` when the worker goes away before it
 * answers.
 */
export async function runAxiWorker(
  executable: string,
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: AxiWorkerOptions,
): Promise<AxiWorkerOutput | undefined> {
  const script = await workerScript(executable);
  if (!script) return undefined;
  options.signal?.throwIfAborted();
  // A rebuilt backend has another version, so its commands go to a worker of that build.
  const endpoint = await workerEndpoint(script);
  if (!endpoint) return undefined;
  const worker = await connection(endpoint, script, options.signal);
  if (!worker) return undefined;
  // The worker runs the command with this call's directory and environment, not its own.
  const output: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (value !== undefined) output[name] = value;
  return worker.run(args, cwd, output, options);
}

/** Close this Pi's connections; used by tests and on shutdown. The shared worker keeps running. */
export function stopAxiWorkers(): void {
  unavailable.clear();
  for (const worker of [...connections.values()]) worker.close();
}
