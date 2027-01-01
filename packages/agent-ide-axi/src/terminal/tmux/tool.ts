import type { Host, ToolResult } from "agent-ide-host";
import { scriptResult } from "pi-agent-resource";
import { registerScriptFunction, type ScriptReply } from "pi-agent-text-editor/api/codemode-script";
import { Type } from "typebox";

import type { OutputWatches } from "#src/terminal/output-watches.ts";
import type { TerminalSessionManager } from "#src/terminal/session-manager.ts";
import { shellInputSource } from "#src/terminal/shell-input.build-time.ts";
import { tmuxDeclaration } from "./tmux-declaration.build-time.ts";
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
  watches: OutputWatches,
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
    description: tmuxDeclaration,
    parameters: tmuxSchema,
    outputSchema: {},
    async execute(_id, { command }, signal): Promise<ToolResult<unknown>> {
      const steering = new AbortController();
      waits.add(steering);
      try {
        return replyWith({
          result: await runTmux(command, {
            manager,
            watches,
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
