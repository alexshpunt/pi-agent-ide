import os from "node:os";
import path from "node:path";

import { type McpServer, parseServer } from "./server-list.ts";

/**
 * The agent gives its own tools as an MCP server. The variable has an entry as in the list of the
 * user. The address is new at each start of the agent, and the process of the chat lives longer, so
 * each script brings the entry.
 */
const ENTRY_VARIABLE = "CODEMODE_AGENT_SERVER";

/** The own tools of the agent, for one script. */
export interface AgentTools {
  /** The entry of their server, as JSON. */
  readonly entry: string;
  /** The session of the agent that runs the script, if the agent tells it. */
  readonly session?: string | undefined;
}

/** The entry for this process, or undefined when the agent gives no tools to scripts. */
export function agentEntry(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[ENTRY_VARIABLE] || undefined;
}

export function agentServer(entry: string): McpServer {
  // The entry has a key, so no login is ever written there.
  const logins = path.join(os.tmpdir(), "codemode-agent-server");
  const server = parseServer(JSON.parse(entry), logins);
  if (server === undefined) throw new Error(`${ENTRY_VARIABLE} is not an MCP server.`);
  return { ...server, isOfAgent: true };
}
