/**
 * The interactive TUI owns the terminal: any other text written there lands over its screen.
 * While it is on the screen, console and stderr output of the whole process goes to a log file.
 */
import { Console } from "node:console";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { format } from "node:util";
import type { Worker } from "node:worker_threads";

/** The log rotates to `<name>.1` before it grows past this size. */
export const DIAGNOSTIC_LOG_LIMIT = 1024 * 1024;

const ENTRY_LIMIT = 64 * 1024;

const STDOUT_METHODS = [
  "clear",
  "count",
  "debug",
  "dir",
  "dirxml",
  "group",
  "groupCollapsed",
  "groupEnd",
  "info",
  "log",
  "table",
  "time",
  "timeEnd",
  "timeLog",
] as const;
const STDERR_METHODS = ["assert", "countReset", "error", "trace", "warn"] as const;

type ConsoleName = (typeof STDOUT_METHODS)[number] | (typeof STDERR_METHODS)[number];
type ConsoleMethod = (...values: unknown[]) => void;

/**
 * Shared by every load of this module: `/reload` and the packaged chunks each have their own
 * copy. Its shape must stay stable, because wrappers of an older load read it.
 */
interface GuardState {
  /** The implementation of the newest load. */
  impl: typeof implementation;
  /** The newest wrapper of each console method and of `stderr.write`. */
  wrappers: Map<string, unknown>;
  /** What each console method was before the first wrap. */
  originals: Map<string, unknown>;
  probing: boolean;
  reached: boolean;
  onWorker?: (worker: Worker) => void;
}

const STATE = Symbol.for("pi-agent-ide.console-guard");

/**
 * In the agent folder, resolved as Pi Agent IDE resolves it for its config files. Not through Pi's
 * `getAgentDir`: modules that import this one are also bundled into programs without Pi.
 */
export function diagnosticLogPath(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.PI_CODING_AGENT_DIR?.trim();
  const agentDirectory = configured
    ? path.resolve(configured)
    : path.join(homedir(), ".pi", "agent");
  return path.join(agentDirectory, "pi-agent-ide", "console.log");
}

/** Whether text written to `stream` now lands on a running TUI, which reads stdin in raw mode. */
function onScreen(stream: { isTTY?: boolean }): boolean {
  try {
    // The stream first: reading `process.stdin` opens it, which a process without a terminal
    // must not do for a diagnostic.
    return stream.isTTY === true && process.stdin.isRaw;
  } catch {
    return false;
  }
}

/** Add one entry to the log. It never throws: a diagnostic that cannot be kept is dropped. */
function append(text: string): void {
  if (text === "") return;
  try {
    const file = diagnosticLogPath();
    const body = text.length > ENTRY_LIMIT ? `${text.slice(0, ENTRY_LIMIT)} …[cut]` : text;
    const entry = `${new Date().toISOString()} pid=${String(process.pid)} ${body}${body.endsWith("\n") ? "" : "\n"}`;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // Several processes share the log, so ask the file, and accept that another one rotated it.
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (size > 0 && size + Buffer.byteLength(entry) > DIAGNOSTIC_LOG_LIMIT) {
      try {
        renameSync(file, `${file}.1`);
      } catch {
        // Rotated by another process, or locked: the entry still goes to the current file.
      }
    }
    appendFileSync(file, entry, { mode: 0o600 });
  } catch {
    // Writing the failure to the console would draw over the TUI.
  }
}

let logConsole: Console | undefined;

/** A console that formats like the global one and writes to the log. */
function toLog(): Console {
  if (!logConsole) {
    const sink = new Writable({
      decodeStrings: false,
      write(chunk: string | Buffer, _encoding, done) {
        append(chunk.toString());
        done();
      },
    });
    logConsole = new Console({ stdout: sink, stderr: sink, colorMode: false });
  }
  return logConsole;
}

const implementation = {
  captures(target: "stdout" | "stderr"): boolean {
    return onScreen(process[target]);
  },
  console(name: ConsoleName, values: unknown[]): void {
    try {
      // `clear` would only wipe the screen; there is nothing of it to keep.
      if (name !== "clear") (toLog()[name] as ConsoleMethod)(...values);
    } catch {
      // A value that cannot be formatted is dropped.
    }
  },
  stderr(chunk: unknown, encoding: unknown): void {
    try {
      if (typeof chunk === "string") {
        append(
          typeof encoding === "string" && Buffer.isEncoding(encoding)
            ? Buffer.from(chunk, encoding).toString("utf8")
            : chunk,
        );
      } else if (chunk instanceof Uint8Array) {
        append(Buffer.from(chunk).toString("utf8"));
      }
    } catch {
      // Dropped, as above.
    }
  },
  /** Node pipes a worker's stdout into ours on its own, past every console method. */
  worker(worker: Worker): void {
    const source = worker.stdout;
    const target = process.stdout;
    const unpiped: unknown[] = [];
    const onUnpipe = (from: unknown): void => {
      unpiped.push(from);
    };
    target.on("unpipe", onUnpipe);
    source.unpipe(target);
    target.removeListener("unpipe", onUnpipe);
    // A worker created with `stdout: true` is not piped: its owner reads it.
    if (!unpiped.includes(source)) return;
    source
      .on("data", (chunk: Buffer) => {
        if (onScreen(target)) append(chunk.toString("utf8"));
        else target.write(chunk);
      })
      .resume();
  },
};

/**
 * Whether calling `method` still arrives in one of our wrappers: another extension that wrapped
 * ours calls it, so a second wrapper would only deepen the chain on every reload.
 */
function reaches(state: GuardState, receiver: unknown, method: ConsoleMethod): boolean {
  state.probing = true;
  state.reached = false;
  try {
    method.call(receiver, "");
  } catch {
    // A broken wrapper does not reach us.
  } finally {
    state.probing = false;
  }
  return state.reached;
}

function wrapConsole(state: GuardState, name: ConsoleName, target: "stdout" | "stderr"): void {
  const methods = console as Record<ConsoleName, ConsoleMethod>;
  const current = methods[name];
  if (state.wrappers.get(name) === current) return;
  // A restored original needs no probe, which would print an empty line through it.
  const restored = state.originals.get(name) === current;
  if (state.wrappers.has(name) && !restored && reaches(state, console, current)) return;
  if (!state.originals.has(name)) state.originals.set(name, current);
  const wrapper: ConsoleMethod = (...values) => {
    if (state.probing) {
      state.reached = true;
      return;
    }
    if (state.impl.captures(target)) state.impl.console(name, values);
    else current.apply(console, values);
  };
  state.wrappers.set(name, wrapper);
  methods[name] = wrapper;
}

function wrapStderr(state: GuardState): void {
  const stream = process.stderr;
  // Called with its stream below, so it needs no binding here.
  const current = stream.write as (...values: unknown[]) => boolean;
  if (state.wrappers.get("stderr") === current) return;
  if (state.wrappers.has("stderr") && reaches(state, stream, current)) return;
  const wrapper = (...values: unknown[]): boolean => {
    if (state.probing) {
      state.reached = true;
      return true;
    }
    if (!state.impl.captures("stderr")) return current.apply(stream, values);
    const [chunk, encoding, callback] = values;
    state.impl.stderr(chunk, encoding);
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") process.nextTick(done);
    return true;
  };
  state.wrappers.set("stderr", wrapper);
  stream.write = wrapper;
}

/**
 * Route console, stderr and worker output to the log while the TUI is on the screen; otherwise it
 * reaches the terminal as before. Safe to call again, as `/reload` does.
 */
export function installConsoleGuard(): void {
  const shared = globalThis as { [STATE]?: GuardState };
  const state: GuardState = (shared[STATE] ??= {
    impl: implementation,
    wrappers: new Map(),
    originals: new Map(),
    probing: false,
    reached: false,
  });
  state.impl = implementation;
  for (const name of STDOUT_METHODS) wrapConsole(state, name, "stdout");
  for (const name of STDERR_METHODS) wrapConsole(state, name, "stderr");
  wrapStderr(state);
  if (state.onWorker) process.removeListener("worker", state.onWorker);
  state.onWorker = (worker) => state.impl.worker(worker);
  process.on("worker", state.onWorker);
}

/**
 * Keep a diagnostic of our own code: always in the log, and on stderr when no TUI is on the screen,
 * as in print, JSON and RPC modes. Never on stdout, which is a protocol in some of them.
 */
export function logDiagnostic(...values: unknown[]): void {
  try {
    const text = format(...values);
    append(text);
    // Not `stderr.write`: the console also swallows the error of a closed pipe.
    if (!onScreen(process.stderr)) console.error(text.endsWith("\n") ? text.slice(0, -1) : text);
  } catch {
    // A diagnostic never fails its caller.
  }
}
