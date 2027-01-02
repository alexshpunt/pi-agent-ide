import { randomUUID } from "node:crypto";
import { link, readdir, rename, rm, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { logDiagnostic } from "#src/api/diagnostic-log.ts";
import { AgentProgram, type ScriptOrigin } from "#src/codemode/agent-program.ts";
import type { WakeAgent } from "#src/codemode/agent-waker.ts";
import { callStates } from "#src/codemode/call-state.ts";
import type { CallTool } from "#src/codemode/caller-tools.ts";
import type { ChatOptions, ChatState } from "#src/codemode/chat.ts";
import type { ScriptResult } from "#src/codemode/run-script.ts";
import { connectSocket } from "#src/core/private-socket.ts";
import {
  type BusyRequest,
  type CallerToolResult,
  type ChatProcessOptions,
  receiveLines,
  type ScriptReply,
  type ScriptRequest,
  sendLine,
} from "./protocol.ts";
import { readChatState, writeChatState } from "./state-file.ts";

const IDLE_CHECK_MS = 30_000;
const OWNER_CHECK_MS = 2_000;
/** A background command that somebody forgot must not keep the process forever. */
const LONGEST_UNUSED_MS = 24 * 60 * 60_000;
const NOTICE_TAKEN = 202;
/** Files of chats that nobody continued. */
const FORGOTTEN_FILE_MS = 30 * 24 * 60 * 60_000;

/**
 * Runs the background process of one chat, until it had nothing to do for some time. The process
 * must have the environment of the chat, because its commands and settings use it.
 */
export async function runChatProcess(
  options: ChatProcessOptions,
  engine?: ChatOptions["engine"],
): Promise<void> {
  // The loser of a start race stops here, before it loads the modules.
  const server = net.createServer();
  if (!(await listenAlone(server, options.socket))) return;

  const state = savedState(options.stateFile);
  // The agent of the last script. A chat has only one.
  let origin: ScriptOrigin | undefined;
  const program = AgentProgram.ofEnvironment();
  const wake: WakeAgent | undefined =
    program &&
    (async (messages) => {
      if (origin === undefined) return false;
      const text = messages.map(({ content }) => content.trimEnd()).join("\n\n");
      const { status } = await program.post("/notices", { script: origin, text });
      return status === NOTICE_TAKEN;
    });
  const { sessionId, cwd } = options;
  const opening = import("#src/codemode/chat.ts").then(({ openChat }) =>
    openChat({ sessionId, cwd, engine, state, onError: report, wake }),
  );
  let lastUse = Date.now();
  let ending = false;

  const end = async () => {
    if (ending) return;
    ending = true;
    const chat = await opening;
    // The next process can start as soon as this one does not listen, and it reads the state.
    writeChatState(options.stateFile, chat.state());
    server.close();
    await chat.close();
    process.exit(0);
  };

  server.on("connection", (socket) => {
    const isBusy = async () => (await opening).isBusy();
    void serve(socket, isBusy, async (request, signal, send, call) => {
      const chat = await opening;
      // The client sends the script to a new process when it did not get `started`.
      if (ending || signal.aborted) return undefined;
      send({ type: "started" });
      lastUse = Date.now();
      const { id, code, withCalls, agent, callerTools: tools, maxOutputTokens } = request;
      origin = request.origin ?? origin;
      const listener =
        withCalls === true ? callStates((state) => send({ type: "call", state })) : undefined;
      const result = await chat.run({
        id,
        code,
        signal,
        listener,
        agent,
        callerTools: tools && { tools, call },
        maxOutputTokens,
      });
      lastUse = Date.now();
      writeChatState(options.stateFile, chat.state());
      return result;
    });
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.on(signal, () => void end());

  const chat = await opening;
  setInterval(
    () => {
      const unused = Date.now() - lastUse;
      if (unused < options.idleMs) return;
      if (!chat.isBusy() || unused > LONGEST_UNUSED_MS) void end();
    },
    Math.min(IDLE_CHECK_MS, options.idleMs),
  );
  const { ownerPid } = options;
  if (ownerPid !== undefined)
    setInterval(() => {
      if (!isRunning(ownerPid)) void end();
    }, OWNER_CHECK_MS);
  await removeForgottenFiles(path.dirname(options.stateFile));
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

type RunRequest = (
  request: ScriptRequest,
  signal: AbortSignal,
  send: (reply: ScriptReply) => void,
  call: CallTool,
) => Promise<ScriptResult | undefined>;

/** Answers one connection. Its close cancels the script. */
async function serve(
  socket: net.Socket,
  isBusy: () => Promise<boolean>,
  run: RunRequest,
): Promise<void> {
  const cancelled = new AbortController();
  socket.on("error", () => void 0);
  socket.on("close", () => cancelled.abort(new Error("The script was cancelled")));
  const send = (reply: ScriptReply) => sendLine(socket, reply);
  try {
    const lines = receiveLines(socket);
    const first = await lines.next();
    if (first.done === true) return;
    const request = first.value as ScriptRequest | BusyRequest;
    if ("ask" in request) {
      send({ type: "busy", busy: await isBusy() });
      return;
    }
    const caller = new Caller(send);
    void caller.receive(lines);
    const result = await run(request, cancelled.signal, send, caller.call);
    if (result !== undefined) send({ type: "result", ...result });
  } catch (error) {
    report(error);
  } finally {
    socket.end();
  }
}

/** Runs the tools of the client. */
class Caller {
  readonly #waiting = new Map<number, (result: CallerToolResult) => void>();
  #count = 0;

  constructor(private readonly send: (reply: ScriptReply) => void) {}

  readonly call: CallTool = async (name, input, signal) => {
    signal.throwIfAborted();
    const id = ++this.#count;
    let cancel = () => {};
    const result = new Promise<unknown>((resolve, reject) => {
      cancel = () => {
        this.send({ type: "callerToolCancelled", id });
        reject(signal.reason as Error);
      };
      this.#waiting.set(id, (answer) => {
        if ("error" in answer) reject(new Error(answer.error));
        else resolve(answer.value);
      });
    });
    signal.addEventListener("abort", cancel, { once: true });
    this.send({ type: "callerTool", id, name, input });
    try {
      return await result;
    } finally {
      this.#waiting.delete(id);
      signal.removeEventListener("abort", cancel);
    }
  };

  async receive(results: AsyncIterable<unknown>): Promise<void> {
    try {
      for await (const line of results) {
        const result = line as CallerToolResult;
        this.#waiting.get(result.id)?.(result);
      }
    } catch (error) {
      report(error);
    }
  }
}

/** The chat works without its old values when nobody can read them. */
function savedState(file: string): ChatState | undefined {
  try {
    return readChatState(file);
  } catch (error) {
    report(error);
    return undefined;
  }
}

/** Listens on the socket. Gives false when another process of the same chat does it already. */
async function listenAlone(server: net.Server, address: string): Promise<boolean> {
  if (await listen(server, address)) return true;
  if (await answers(address)) return false;
  // The file is left from a process that was killed. Two new processes can come here together, so
  // look again at the file that was really taken away.
  const taken = `${address}.${randomUUID().slice(0, 8)}`;
  await rename(address, taken).catch(ignoreMissing);
  if (await answers(taken)) {
    await link(taken, address).catch(() => void 0);
    await rm(taken, { force: true });
    return false;
  }
  await rm(taken, { force: true });
  return listen(server, address);
}

function listen(server: net.Server, address: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(false);
      else reject(error);
    };
    server.once("error", failed);
    server.listen(address, () => {
      server.off("error", failed);
      resolve(true);
    });
  });
}

async function answers(address: string): Promise<boolean> {
  const socket = await connectSocket(address).catch(() => undefined);
  socket?.destroy();
  return socket !== undefined;
}

async function removeForgottenFiles(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    const file = path.join(directory, name);
    const stats = await stat(file).catch(ignoreMissing);
    if (stats === undefined || Date.now() - stats.mtimeMs < FORGOTTEN_FILE_MS) continue;
    if (name.endsWith(".sock") && (await answers(file))) continue;
    await rm(file, { force: true });
  }
}

function ignoreMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

function report(error: unknown): void {
  logDiagnostic("codemode", error);
}
