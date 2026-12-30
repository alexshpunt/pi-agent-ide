import type { Host, ToolResult } from "agent-ide-host";
import { scriptResult } from "pi-agent-resource";
import { registerScriptFunction, type ScriptReply } from "pi-agent-text-editor/api/codemode-script";
import { Type } from "typebox";

import type { TerminalSessionManager } from "#src/terminal/session-manager.ts";
import { shellInputSource } from "#src/terminal/shell-input.build-time.ts";
import { runTmux } from "./run.ts";

const tmuxSchema = Type.Object(
  { command: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

/**
 * Registers `tmux(command)`, which controls the sessions of the shell tools. The returned callback ends
 * its waits, because the user wrote a message.
 */
export function registerTmuxTool(
  host: Host,
  manager: TerminalSessionManager,
  owner: () => string | undefined,
): () => void {
  const waits = new Set<AbortController>();
  host.registerTool({
    name: "tmux",
    label: "tmux",
    namespace: {
      name: "ide_terminal",
      description: "Run shell commands in persistent terminal sessions.",
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      "Global function tmux(command): controls the sessions of the shell tools and returns text. Commands: send-keys, capture-pane, wait-for-text, wait-for-silence, wait-for-exit, kill-session, list-sessions, help. Example: const { session } = await bash(\"npm run dev\", { background: true }); await tmux(`wait-for-text -t ${session} -E 'ready|Error'`); await tmux(`send-keys -t ${session} C-c`); await tmux(`wait-for-exit -t ${session}`). wait-for-text looks only at output after the last send-keys. When nothing else is left to do, end your turn: you get a message when the command ends.",
    parameters: tmuxSchema,
    outputSchema: {},
    async execute(_id, { command }, signal): Promise<ToolResult<unknown>> {
      const steering = new AbortController();
      waits.add(steering);
      try {
        return replyWith({
          result: await runTmux(command, {
            manager,
            owner,
            signal: signal ? AbortSignal.any([signal, steering.signal]) : steering.signal,
          }),
        });
      } catch (error) {
        signal?.throwIfAborted();
        return replyWith({ failed: error instanceof Error ? error.message : String(error) });
      } finally {
        waits.delete(steering);
      }
    },
  });
  registerScriptFunction(host, "tmux", shellInputSource);
  return () => {
    for (const wait of waits) wait.abort();
  };
}

function replyWith(reply: ScriptReply): ToolResult<unknown> {
  return scriptResult(reply, String("failed" in reply ? reply.failed : reply.result), {});
}
