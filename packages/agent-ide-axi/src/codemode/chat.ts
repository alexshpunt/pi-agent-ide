import type { HostMessage } from "agent-ide-host";

import type { PendingWork } from "#src/api/pending-work.ts";
import type { AgentTools } from "#src/mcp-servers/agent-server.ts";
import type { ChatServers, ScriptServers } from "#src/mcp-servers/chat-servers.ts";
import { serversFile } from "#src/mcp-servers/servers-file.ts";
import { AgentWaker, type WakeAgent } from "./agent-waker.ts";
import type { CallerTools } from "./caller-tools.ts";
import { createModuleHost, registerScriptModules } from "./modules.ts";
import { runScript, type ScriptContent, type ScriptResult, type ScriptRun } from "./run-script.ts";
import { type NestedCallListener, type ScriptHost } from "./script-host.ts";
import { SCRIPT_TOOL } from "./script-tool.ts";

export interface ChatOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly engine?: ScriptRun["engine"];
  /** The state of the same chat from an earlier process. */
  readonly state?: ChatState;
  /** Gets the errors that belong to no script. */
  readonly onError: (error: unknown) => void;
  /** Without it, all messages wait for the result of the next script. */
  readonly wake?: WakeAgent | undefined;
}

/** What a chat keeps when its process ends. */
export interface ChatState {
  /** The values of `store`. */
  readonly store: Readonly<Record<string, unknown>>;
  /** The messages that the model did not get yet. */
  readonly messages: readonly HostMessage[];
}

export interface ScriptCall {
  /** Unique in the chat. The IDs of the nested calls begin with it. */
  readonly id: string;
  readonly code: string;
  readonly signal?: AbortSignal;
  readonly listener?: NestedCallListener | undefined;
  readonly agent?: AgentTools | undefined;
  readonly callerTools?: CallerTools | undefined;
  readonly maxOutputTokens?: number | undefined;
}

/** One chat of an agent without Pi: its tools, terminals, seen files and `store`. */
export interface Chat {
  /** Runs a script. Several can run at the same time. */
  run(call: ScriptCall): Promise<ScriptResult>;
  state(): ChatState;
  /** Whether a script or a background command runs, or a message is on its way to the agent. */
  isBusy(): boolean;
  close(): Promise<void>;
}

/**
 * Starts the modules of the IDE for one chat. They read the environment and the working folder of
 * the process, so each chat needs a process or a worker of its own.
 */
export async function openChat({
  sessionId,
  cwd,
  engine,
  state,
  onError,
  wake,
}: ChatOptions): Promise<Chat> {
  const running = new Set<Promise<unknown>>();
  const { host, config } = await createModuleHost({
    cwd,
    sessionId,
    onError,
    onMessage: (message) => waker?.messageCame(message),
  });
  const waker = wake && new AgentWaker(host, wake, () => running.size > 0, onError);
  await registerScriptModules(host, config);
  await host.emit("session_start", { reason: "startup" });

  for (const message of state?.messages ?? []) host.sendMessage(message);
  const store: Record<string, unknown> = { ...state?.store };
  const closed = new AbortController();
  let servers: Promise<ChatServers> | undefined;

  const execute = async (call: ScriptCall): Promise<ScriptResult> => {
    const { id, code, signal, listener, agent, callerTools, maxOutputTokens } = call;
    // The script functions put their definitions in front of the script.
    const input = { code };
    await host.emit("tool_call", { toolName: SCRIPT_TOOL, toolCallId: id, input });
    if (serversFile() !== undefined || agent !== undefined || callerTools !== undefined)
      servers ??= openServers(cwd);
    const result = await runScript({
      host,
      servers: await scriptServers(await servers, agent, callerTools, onError),
      callerTools,
      scriptId: id,
      code: input.code,
      store,
      signal: signal === undefined ? closed.signal : AbortSignal.any([signal, closed.signal]),
      listener,
      maxOutputTokens,
      engine,
    });
    return finish(host, id, result, signal?.aborted === true);
  };

  return {
    async run(call) {
      closed.signal.throwIfAborted();
      const script = execute(call);
      running.add(script);
      try {
        return await script;
      } finally {
        running.delete(script);
        // The modules forget the calls of a turn now. The calls of another script still need them.
        if (running.size === 0) await host.emit("agent_end", {});
      }
    },
    state: () => ({ store, messages: host.messages }),
    isBusy() {
      if (running.size > 0 || waker?.works === true) return true;
      const pending: PendingWork[] = [];
      host.events.emit("agent:pending-work", {
        version: 1,
        add: (work: PendingWork) => pending.push(work),
      });
      return pending.some(({ wakes }) => wakes);
    },
    async close() {
      closed.abort(new Error("The chat was closed"));
      await Promise.allSettled(running);
      await Promise.all([
        servers?.then((opened) => opened.close()),
        host.emit("session_shutdown", { reason: "quit" }),
      ]);
    },
  };
}

/** Lets the modules add to the result, such as the edits of the script, and adds the messages. */
async function finish(
  host: ScriptHost,
  id: string,
  result: ScriptResult,
  cancelled: boolean,
): Promise<ScriptResult> {
  const { content } = await host.changeResult(SCRIPT_TOOL, id, {
    content: result.content.map((item) => ({ ...item })),
    details: undefined,
    isError: result.isError,
  });
  // Nobody reads the result of a cancelled script, so the messages wait for the next one.
  const messages = cancelled ? [] : host.takeMessages();
  return { content: [...messages.map(messageContent), ...content], isError: result.isError };
}

function messageContent({ content }: HostMessage): ScriptContent {
  return { type: "text", text: `<notice>\n${content.trimEnd()}\n</notice>` };
}

/** The code for the servers loads only in a chat that has some. */
async function openServers(cwd: string): Promise<ChatServers> {
  const { ChatServers } = await import("#src/mcp-servers/chat-servers.ts");
  return new ChatServers({ file: serversFile(), cwd });
}

/** A list that is broken stops no script: `api` tells the reason. */
async function scriptServers(
  servers: ChatServers | undefined,
  agent: AgentTools | undefined,
  callerTools: CallerTools | undefined,
  onError: (error: unknown) => void,
): Promise<ScriptServers | undefined> {
  try {
    return await servers?.forScript(agent, callerTools);
  } catch (error) {
    onError(error);
    const fail = () => Promise.reject(error);
    return {
      namespaces: [],
      tool: () => {
        throw error;
      },
      globals: [{ name: "api", execute: fail }],
    };
  }
}
