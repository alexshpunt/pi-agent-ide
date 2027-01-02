import { hookAddress } from "#src/agent-hooks/hook-socket.ts";

/** Where the MCP server of a session listens to the hooks. Each session of Codex has its own server. */
export const sessionAddress = (session: string) => hookAddress(`codex-${session}`);

/** The MCP server gets an almost empty environment from Codex, so the hooks tell where Codex is. */
export interface CodexPlace {
  /** `CODEX_HOME`. */
  readonly home?: string | undefined;
  /** The folder of the npm package of Codex. */
  readonly npmPackage?: string | undefined;
}

/** What the hook tells the MCP server after a turn. */
export interface TurnEnded {
  /** The user stopped the turn, so the news must not continue it. */
  readonly stopped: boolean;
}
