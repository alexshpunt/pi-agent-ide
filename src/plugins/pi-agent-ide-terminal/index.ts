import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ModuleContext } from "agent-ide-axi/module-context";
import registerTerminalCore from "agent-ide-axi/terminal/extension";

import { toolPresentation } from "#src/composite/presentation.ts";
import { hostWithDrawing } from "#src/extensions/drawing.ts";
import { registerNoticeDrawing } from "#src/plugins/pi-agent-ide-terminal/src/notice-drawing.ts";
import { observeQueuedSteering } from "#src/plugins/pi-agent-ide-terminal/src/steering.ts";
import { terminalToolDrawing } from "#src/plugins/pi-agent-ide-terminal/src/tool-drawing.ts";

export default async function registerTerminal(
  pi: ExtensionAPI,
  context?: ModuleContext,
): Promise<void> {
  registerNoticeDrawing(pi);
  const drawing = terminalToolDrawing(() => toolPresentation(context?.preferences["ui.terminal"]));
  const terminals = await registerTerminalCore(hostWithDrawing(pi, drawing));

  let stopObserving = (): void => {};
  pi.on("session_start", (_event, { sessionManager }) => {
    stopObserving();
    stopObserving = observeQueuedSteering((session) => {
      if (session.sessionManager === sessionManager) terminals.releaseWaits();
    });
  });
  pi.on("session_shutdown", () => stopObserving());
}
