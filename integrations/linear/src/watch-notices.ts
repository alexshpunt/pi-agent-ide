import { readFile } from "node:fs/promises";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/**
 * Changes of Linear's MCP tools that the backend noticed but could not deliver as a project notice.
 * The backend writes them to `linear-mcp-watch.json` (linear-axi `api/watch.ts`).
 */
export async function pendingWatchNotices(agentDir = getAgentDir()): Promise<string[]> {
  try {
    const value: unknown = JSON.parse(
      await readFile(path.join(agentDir, "linear-mcp-watch.json"), "utf8"),
    );
    const pending = (value as { pending?: unknown }).pending;
    if (!Array.isArray(pending)) return [];
    return pending.flatMap((entry: unknown) => {
      const { difference, reason } = (entry ?? {}) as { difference?: unknown; reason?: unknown };
      return typeof difference === "string" ? [`${difference} (${String(reason)})`] : [];
    });
  } catch {
    return [];
  }
}
