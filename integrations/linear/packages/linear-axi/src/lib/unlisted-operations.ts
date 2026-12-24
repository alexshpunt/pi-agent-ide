import type { McpTool } from "#axi/types.ts";
// Linear stopped listing these operations on 2026-12-24 but still answers them. The file holds
// their last listed schemas; LPT-3151 moves the integration to the new operations.
import schemas from "./unlisted-operations.json" with { type: "json" };

/** The live tools, plus every catalog operation the server no longer lists. */
export function withUnlistedOperations(listed: readonly McpTool[]): McpTool[] {
  const names = new Set(listed.map((tool) => tool.name));
  return [...listed, ...structuredClone(schemas).filter((tool) => !names.has(tool.name))];
}
