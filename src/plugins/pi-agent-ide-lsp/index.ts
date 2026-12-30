import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import registerLspCore from "agent-ide-axi/backend/lsp-registration";
import { toolCallHeader } from "pi-agent-tool-ui";

import { hostWithDrawing } from "#src/extensions/drawing.ts";

const lspRenderers: ToolRenderers = {
  renderCall: (input, theme, context) =>
    toolCallHeader(
      context.lastComponent,
      {
        tool: "lsp",
        primary: { text: (input as { method: string }).method, color: "accent", truncate: "end" },
        expanded: context.expanded,
      },
      theme,
    ),
};

export default async function registerLsp(pi: ExtensionAPI): Promise<void> {
  await registerLspCore(hostWithDrawing(pi, lspRenderers));
}
