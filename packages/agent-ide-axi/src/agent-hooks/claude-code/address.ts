import { hookAddress } from "#src/agent-hooks/hook-socket.ts";

/** Where the MCP server of one Claude Code listens to the hooks. Claude Code starts both. */
export const pluginAddress = (claudePid: number | string) => hookAddress(`claude-${claudePid}`);

/** What the hook tells the MCP server after a turn. */
export interface NextNews {
  /** A session that ends after its turn, such as `claude -p`, waits only for work that still runs. */
  readonly onlyWhileBusy: boolean;
}
