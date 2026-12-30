import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import registerReadCore, { type ReadDetails, type ReadRequest } from "pi-agent-read/core";
import { toolCallHeader } from "pi-agent-tool-ui";

import { hostWithDrawing } from "#src/extensions/drawing.ts";

const readRenderers: ToolRenderers = {
  renderCall: (input, theme, context) =>
    toolCallHeader(
      context.lastComponent,
      {
        tool: "read",
        primary: { text: (input as ReadRequest).path, color: "accent", truncate: "start" },
        expanded: context.expanded,
      },
      theme,
    ),
  renderResult(result, _options, theme, context) {
    const [block] = result.content;
    const { summary } = result.details as ReadDetails;
    const text = summary ?? (block?.type === "text" ? block.text : "");
    return new Text(theme.fg(context.isError ? "error" : "muted", text), 0, 0);
  },
};

export default async function registerRead(pi: ExtensionAPI): Promise<void> {
  await registerReadCore(hostWithDrawing(pi, readRenderers));
}
