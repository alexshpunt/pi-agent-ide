import path from "node:path";
import type { ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { remoteShellProfile, resolveShellProfile } from "agent-ide-axi/terminal/shell-profile";
import type { TerminalSessionSnapshot } from "agent-ide-axi/terminal/types";
import { toolCallHeader } from "pi-agent-tool-ui";

import { effectiveToolPresentation, type ToolPresentation } from "#src/composite/presentation.ts";
import { renderRunCall, renderRunResult } from "#src/plugins/pi-agent-ide-terminal/src/renderer.ts";

const TMUX_ROWS = 6;

/** The look of the tools `bash`, `powershell` and `tmux`. */
export function terminalToolDrawing(
  presentation: () => ToolPresentation,
): (toolName: string) => ToolRenderers {
  const local = resolveShellProfile();
  return (toolName) =>
    toolName === "tmux" ? tmuxDrawing : shellDrawing(toolName, local, presentation);
}

function shellDrawing(
  toolName: string,
  local: ReturnType<typeof resolveShellProfile>,
  presentation: () => ToolPresentation,
): ToolRenderers {
  const remoteProfile = remoteShellProfile(toolName === "powershell" ? "windows" : "linux");
  return {
    renderCall(input, theme, context) {
      const args = input as Record<string, unknown>;
      if (effectiveToolPresentation(presentation(), context.expanded) === "disabled")
        return new Text(theme.fg("toolTitle", toolName), 0, 0);
      const command = typeof args.command === "string" ? args.command : "";
      const directory = typeof args.cwd === "string" ? args.cwd : "";
      const remote = directory.startsWith("ssh:");
      return renderRunCall(
        command,
        args.background === true,
        remote ? directory : path.resolve(process.cwd(), directory),
        remote ? remoteProfile : local,
        theme,
        typeof args.name === "string" ? args.name : undefined,
      );
    },
    renderResult(result, { expanded }, theme, context) {
      const details = result.details as Partial<TerminalSessionSnapshot> | undefined;
      // A call refused before any session started has no snapshot to draw.
      if (context.isError && details?.status === undefined) {
        // The refusal is the first paragraph; guidance appended after it is not part of it.
        const message = result.content.find((part) => part.type === "text");
        const refusal = message?.text.split("\n\n")[0] ?? "Command was not started.";
        return new Text(theme.fg("error", refusal), 0, 0);
      }
      return renderRunResult(
        details ?? {},
        effectiveToolPresentation(presentation(), expanded),
        theme,
      );
    },
  };
}

const tmuxDrawing: ToolRenderers = {
  renderCall: (input, theme, context) =>
    toolCallHeader(
      context.lastComponent,
      {
        tool: "tmux",
        primary: {
          text: (input as { command: string }).command,
          color: "accent",
          truncate: "end",
        },
        expanded: context.expanded,
      },
      theme,
    ),
  renderResult(result, { expanded }, theme) {
    const block = result.content.find((part) => part.type === "text");
    const lines = (block?.text ?? "").split("\n");
    return new Text(
      theme.fg("toolOutput", lines.slice(expanded ? 0 : -TMUX_ROWS).join("\n")),
      0,
      0,
    );
  },
};
