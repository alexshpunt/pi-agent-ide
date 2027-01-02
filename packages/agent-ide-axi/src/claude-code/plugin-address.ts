import { privateDirectory, privateSocket } from "#src/core/private-socket.ts";

const PROGRAM = "agent-ide-axi";

/** The folder of the sockets. Only this user can enter it. */
export const pluginDirectory = () => privateDirectory(PROGRAM);

/** Where the MCP server of one Claude Code listens to the hooks. Claude Code starts both. */
export function pluginAddress(claudePid: number | string): string {
  return privateSocket(PROGRAM, pluginDirectory(), `claude-${claudePid}`);
}

/** What the MCP server tells the hook after a call of `codemode`. */
export interface AfterCall {
  /** What the script changed, for the user. Empty without changes. */
  readonly diff: string;
  /** What happened meanwhile, for the model. Empty without news. */
  readonly news: string;
}

/** What the hook tells the MCP server after a turn. */
export interface NextNews {
  /** A session that ends after its turn, such as `claude -p`, waits only for work that still runs. */
  readonly onlyWhileBusy: boolean;
}
