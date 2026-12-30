import type { HostMessage, HostTurnStart } from "agent-ide-host";

import {
  configuredFeatureFlags,
  readPiAgentIdeExtensionsConfig,
  resolvePiAgentIdeExtensionsConfigPaths,
} from "#src/settings/extensions-config.ts";
import { registerScriptModules } from "./modules.ts";
import { runScript, type ScriptContent, type ScriptResult, type ScriptRun } from "./run-script.ts";
import { type NestedCallListener, SCRIPT_TOOL, ScriptHost } from "./script-host.ts";

export interface ChatOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly engine?: ScriptRun["engine"];
  /** Gets the errors that belong to no script. */
  readonly onError: (error: unknown) => void;
}

export interface ScriptCall {
  /** Unique in the chat. The IDs of the nested calls begin with it. */
  readonly id: string;
  readonly code: string;
  readonly signal?: AbortSignal;
  readonly listener?: NestedCallListener;
}

/** One chat of an agent without Pi: its tools, terminals, seen files and `store`. */
export interface Chat {
  /** Runs a script. Several can run at the same time. */
  run(call: ScriptCall): Promise<ScriptResult>;
  /** What the modules tell a model about their script functions, by the name of the section. */
  describe(): Promise<Readonly<Record<string, string>>>;
  close(): Promise<void>;
}

/**
 * Starts the modules of the IDE for one chat. They read the environment and the working folder of
 * the process, so each chat needs a process or a worker of its own.
 */
export async function openChat({ sessionId, cwd, engine, onError }: ChatOptions): Promise<Chat> {
  const config = await readPiAgentIdeExtensionsConfig(
    resolvePiAgentIdeExtensionsConfigPaths(process.env, undefined, cwd),
  );
  const host = new ScriptHost({ cwd, sessionId, flags: configuredFeatureFlags(config), onError });
  await registerScriptModules(host, config);
  await host.emit("session_start", { reason: "startup" });

  const store: Record<string, unknown> = {};
  const closed = new AbortController();
  const running = new Set<Promise<unknown>>();

  const execute = async ({ id, code, signal, listener }: ScriptCall): Promise<ScriptResult> => {
    // The script functions put their definitions in front of the script.
    const input = { code };
    await host.emit("tool_call", { toolName: SCRIPT_TOOL, toolCallId: id, input });
    const result = await runScript({
      host,
      scriptId: id,
      code: input.code,
      store,
      signal: signal === undefined ? closed.signal : AbortSignal.any([signal, closed.signal]),
      listener,
      engine,
    });
    return finish(host, id, result);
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
    async describe() {
      const event: HostTurnStart = { systemPromptOptions: { sections: {} } };
      await host.emit("before_agent_start", event);
      return event.systemPromptOptions.sections;
    },
    async close() {
      closed.abort(new Error("The chat was closed"));
      await Promise.allSettled(running);
      await host.emit("session_shutdown", { reason: "quit" });
    },
  };
}

/** Lets the modules add to the result, such as the edits of the script, and adds the messages. */
async function finish(host: ScriptHost, id: string, result: ScriptResult): Promise<ScriptResult> {
  const { content } = await host.changeResult(SCRIPT_TOOL, id, {
    content: result.content.map((item) => ({ ...item })),
    details: undefined,
    isError: result.isError,
  });
  const messages = host.takeMessages().map(messageContent);
  return { content: [...messages, ...content], isError: result.isError };
}

function messageContent({ content }: HostMessage): ScriptContent {
  return { type: "text", text: `<notice>\n${content.trimEnd()}\n</notice>` };
}
