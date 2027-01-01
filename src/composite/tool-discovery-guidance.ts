import type { ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

/** Replace Pi's missing-member hint without changing the stack, output or call ledger. */
export function explainCodemodeDiscoveryError(
  event: ToolResultEvent,
): ToolResultEventResult | undefined {
  if (event.toolName !== "codemode" || !event.isError) return;
  const [header] = event.content;
  if (header?.type !== "text" || !header.text.startsWith("Script failed\n")) return;

  const marker = "Script error:\n";
  for (let index = event.content.length - 1; index > 0; index--) {
    const block = event.content[index];
    if (block?.type !== "text") continue;
    const error = block.text.lastIndexOf(marker);
    if (error === -1) continue;
    const start = error + marker.length;
    const remainder = block.text.slice(start);
    const corrected = remainder.replace(
      /^TypeError: tools\.tool_search does not exist\.[^\r\n]*/u,
      "TypeError: tool_search is for direct calls only. Replace tools.tool_search({ query, limit }) with searchTools(query, { limit }).",
    );
    if (corrected === remainder) return;
    const content = [...event.content];
    content[index] = { ...block, text: block.text.slice(0, start) + corrected };
    return { content };
  }
}
