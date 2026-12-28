import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { registerScriptFunction, type ScriptReply } from "pi-agent-text-editor/api/codemode-script";
import { toolCallHeader } from "pi-agent-tool-ui";
import { Type } from "typebox";

import type { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { shellInputSource } from "#src/plugins/pi-agent-ide-terminal/src/shell-input.build-time.ts";
import { runTmux } from "#src/plugins/pi-agent-ide-terminal/src/tmux/run.ts";

const RESULT_ROWS = 6;
const tmuxSchema = Type.Object(
  { command: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

/**
 * Registers `tmux(command)`, which controls the sessions of the shell tools. The returned callback ends
 * its waits, because the user wrote a message.
 */
export function registerTmuxTool(
  pi: ExtensionAPI,
  manager: TerminalSessionManager,
  owner: () => string | undefined,
): () => void {
  const waits = new Set<AbortController>();
  pi.registerTool({
    name: "tmux",
    label: "tmux",
    exposure: "codemode",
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
    renderCall: ({ command }, theme, context) =>
      toolCallHeader(
        context.lastComponent,
        {
          tool: "tmux",
          primary: { text: command, color: "accent", truncate: "end" },
          expanded: context.expanded,
        },
        theme,
      ),
    renderResult(result, { expanded }, theme) {
      const block = result.content.find((part) => part.type === "text");
      const lines = (block?.text ?? "").split("\n");
      return new Text(
        theme.fg("toolOutput", lines.slice(expanded ? 0 : -RESULT_ROWS).join("\n")),
        0,
        0,
      );
    },
    async execute(_id, { command }, signal): Promise<AgentToolResult<unknown>> {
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
  registerScriptFunction(pi, "tmux", shellInputSource);
  return () => {
    for (const wait of waits) wait.abort();
  };
}

function replyWith(reply: ScriptReply): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: String("failed" in reply ? reply.failed : reply.result) }],
    details: {},
    structuredContent: { status: "success", data: { reply }, errors: [] },
  } as AgentToolResult<unknown>;
}
