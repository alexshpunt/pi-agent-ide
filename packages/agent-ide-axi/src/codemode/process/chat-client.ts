import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import type net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ScriptOrigin } from "#src/codemode/agent-program.ts";
import type { CallState } from "#src/codemode/call-state.ts";
import type { CallerTools } from "#src/codemode/caller-tools.ts";
import type { ScriptResult } from "#src/codemode/run-script.ts";
import type { AgentTools } from "#src/mcp-servers/agent-server.ts";
import {
  connectSocket,
  preparePrivateDirectory,
  privateDirectory,
  privateSocket,
  shortHash,
} from "#src/core/private-socket.ts";
import {
  type ChatProcessOptions,
  receiveLines,
  type ScriptReply,
  type ScriptRequest,
  sendLine,
} from "./protocol.ts";

const PROGRAM = "agent-ide-axi";
const IDLE_MS = 10 * 60_000;
const START_TIMEOUT_MS = 30_000;
const START_POLL_MS = 25;
/** A process can end between the connection and the script. */
const ATTEMPTS = 3;
const LOG_TAIL_CHARACTERS = 2000;

export interface ChatClientOptions {
  /** The same for all programs that belong to one chat, such as its MCP server and its commands. */
  readonly chat: string;
  /** The folder of the chat. Relative paths of the scripts start here. */
  readonly cwd: string;
  /** Starts the background process. It gets {@link ChatProcessOptions} as one more argument. */
  readonly program: {
    readonly command: string;
    readonly args: readonly string[];
    /** Processes of different versions do not talk to each other. */
    readonly version: string;
    readonly env?: NodeJS.ProcessEnv;
  };
  readonly directory?: string;
  readonly idleMs?: number;
  /** The chat has no other program than this one, so its background process ends with it. */
  readonly single?: boolean;
}

export interface ScriptOptions {
  /** Its abort cancels the script. */
  readonly signal?: AbortSignal;
  /** Gets each new state of the calls that the script makes. */
  readonly onCall?: ((state: CallState) => void) | undefined;
  /** The call of the agent that runs the script. Later news about the script goes to this agent. */
  readonly origin?: ScriptOrigin | undefined;
  readonly agent?: AgentTools | undefined;
  readonly callerTools?: CallerTools | undefined;
  readonly maxOutputTokens?: number | undefined;
}

/** Runs the scripts of one chat in its background process, and starts the process when needed. */
export class ChatClient {
  readonly #directory: string;
  readonly #log: string;
  readonly #process: ChatProcessOptions;
  #starting: Promise<net.Socket> | undefined;

  constructor(private readonly options: ChatClientOptions) {
    const { chat, cwd, program } = options;
    this.#directory = options.directory ?? privateDirectory(PROGRAM);
    const id = shortHash(JSON.stringify([chat, cwd]));
    const key = shortHash(JSON.stringify([id, program.version]));
    this.#log = path.join(this.#directory, `${key}.log`);
    this.#process = {
      socket: privateSocket(PROGRAM, this.#directory, key),
      // The next version continues the chat, so its name has no version.
      stateFile: path.join(this.#directory, `${id}.json`),
      sessionId: `codemode-${id}`,
      cwd,
      idleMs: options.idleMs ?? IDLE_MS,
      ownerPid: options.single === true ? process.pid : undefined,
    };
  }

  async run(code: string, options: ScriptOptions = {}): Promise<ScriptResult> {
    const { onCall, origin, agent, signal, callerTools, maxOutputTokens } = options;
    const request: ScriptRequest = {
      id: randomUUID(),
      code,
      withCalls: onCall !== undefined,
      origin,
      agent,
      callerTools: callerTools?.tools,
      maxOutputTokens,
    };
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const result = await exchange(await this.#connect(signal), request, options);
      if (result === "stopped")
        throw this.#failure(
          "The background process of the chat stopped while the script ran. The changes that the script already made remain.",
        );
      if (result !== "refused") return result;
    }
    throw this.#failure("The background process of the chat does not start.");
  }

  /** Whether a script or a background command runs, or a message is on its way to the agent. */
  async isBusy(): Promise<boolean> {
    const socket = await connectSocket(this.#process.socket);
    if (socket === undefined) return false;
    try {
      sendLine(socket, { ask: "busy" });
      for await (const line of receiveLines(socket)) {
        const reply = line as ScriptReply;
        if (reply.type === "busy") return reply.busy;
      }
      return false;
    } finally {
      socket.destroy();
    }
  }

  async #connect(signal: AbortSignal | undefined): Promise<net.Socket> {
    const socket = await connectSocket(this.#process.socket, signal);
    if (socket !== undefined) return socket;
    // Several scripts can start at the same time, and one process is enough for them.
    if (this.#starting !== undefined) {
      await this.#starting;
      return this.#connect(signal);
    }
    this.#starting = this.#start();
    try {
      return await this.#starting;
    } finally {
      this.#starting = undefined;
    }
  }

  async #start(): Promise<net.Socket> {
    await preparePrivateDirectory(this.#directory);
    const child = this.#spawn();
    const ended = new AbortController();
    let failure = "It does not answer.";
    child.once("error", ({ message }) => {
      failure = message;
      ended.abort();
    });
    // Code 0 means that another process of this chat was faster.
    child.once("exit", (code, signal) => {
      if (code === 0) return;
      failure = `It ended with ${signal ?? `code ${code}`}.`;
      ended.abort();
    });
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (!ended.signal.aborted && Date.now() < deadline) {
      const socket = await connectSocket(this.#process.socket);
      if (socket !== undefined) return socket;
      await delay(START_POLL_MS);
    }
    throw this.#failure(`The background process of the chat does not start. ${failure}`);
  }

  #spawn(): ChildProcess {
    const { command, args, env } = this.options.program;
    const log = openSync(this.#log, "w", 0o600);
    try {
      const child = spawn(command, [...args, JSON.stringify(this.#process)], {
        cwd: this.options.cwd,
        env,
        detached: true,
        stdio: ["ignore", log, log],
        windowsHide: true,
      });
      child.unref();
      return child;
    } finally {
      closeSync(log);
    }
  }

  #failure(message: string): Error {
    let log = "";
    try {
      log = readFileSync(this.#log, "utf8").trim().slice(-LOG_TAIL_CHARACTERS);
    } catch {
      // The process did not start, so it has no log.
    }
    return new Error(log === "" ? message : `${message}\nEnd of ${this.#log}:\n${log}`);
  }
}

/** Runs the script, or tells whether the process ended before or after its start. */
async function exchange(
  socket: net.Socket,
  request: ScriptRequest,
  { signal, onCall, callerTools }: ScriptOptions,
): Promise<ScriptResult | "refused" | "stopped"> {
  const cancel = () => socket.destroy();
  signal?.addEventListener("abort", cancel);
  let started = false;
  const running = new Map<number, AbortController>();
  const runTool = async (id: number, name: string, input: unknown) => {
    const cancelled = new AbortController();
    running.set(id, cancelled);
    const result = await callTool(callerTools, name, input, cancelled.signal);
    running.delete(id);
    if (!socket.destroyed) sendLine(socket, { id, ...result });
  };
  try {
    sendLine(socket, request);
    for await (const line of receiveLines(socket)) {
      const reply = line as ScriptReply;
      if (reply.type === "started") started = true;
      else if (reply.type === "call") onCall?.(reply.state);
      else if (reply.type === "callerTool") void runTool(reply.id, reply.name, reply.input);
      else if (reply.type === "callerToolCancelled") running.get(reply.id)?.abort();
      else if (reply.type === "result") return { content: reply.content, isError: reply.isError };
    }
    signal?.throwIfAborted();
    return started ? "stopped" : "refused";
  } finally {
    signal?.removeEventListener("abort", cancel);
    socket.destroy();
    for (const cancelled of running.values()) cancelled.abort();
  }
}

async function callTool(
  callerTools: CallerTools | undefined,
  name: string,
  input: unknown,
  signal: AbortSignal,
): Promise<{ readonly value: unknown } | { readonly error: string }> {
  try {
    if (callerTools === undefined) throw new Error(`Nobody runs the tool ${name}.`);
    // A line has no `undefined`.
    return { value: (await callerTools.call(name, input, signal)) ?? null };
  } catch (error) {
    return { error: (error as Error).message };
  }
}
