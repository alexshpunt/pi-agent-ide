import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { TerminalSessionManager } from "agent-ide-axi/terminal/session-manager";
import { resolveShellProfile } from "agent-ide-axi/terminal/shell-profile";
import { registerTerminalTools } from "agent-ide-axi/terminal/tools";
import { TerminalNotices } from "agent-ide-axi/terminal/notices";
import { registerTerminalOrigins } from "agent-ide-axi/terminal/origin";

import { hostWithDrawing } from "#src/extensions/drawing.ts";
import { registerNoticeDrawing } from "#src/plugins/pi-agent-ide-terminal/src/notice-drawing.ts";
import { terminalToolDrawing } from "#src/plugins/pi-agent-ide-terminal/src/tool-drawing.ts";

/** Exercise real terminal notices with a short idle interval. */
export default function registerStaleTerminal(pi: ExtensionAPI): void {
  const manager = new TerminalSessionManager();
  const ui = new TerminalNotices(pi, manager, 300);
  registerNoticeDrawing(pi);
  registerTerminalTools(hostWithDrawing(pi, terminalToolDrawing(() => "compact")), manager, resolveShellProfile("linux", { SHELL: "/bin/bash" }), ui, undefined, registerTerminalOrigins(pi));
  pi.on("session_start", (_event, context) => ui.bind(context));
  pi.on("agent_settled", (_event, context) => ui.onAgentSettled(context));
  pi.on("session_shutdown", async () => {
    ui.dispose();
    await manager.dispose();
  });
}
