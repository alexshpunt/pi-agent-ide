import os from "node:os";
import path from "node:path";

import { type McpServer, parseServer } from "./server-list.ts";

/**
 * The own tools of the agent, for one script. The address of their server is new at each start of
 * the agent, and the process of the chat lives longer, so each script brings the entry.
 */
export interface AgentTools {
  /** The entry of their server, as JSON. */
  readonly entry: string;
  /** The session of the agent that runs the script, if the agent tells it. */
  readonly session?: string | undefined;
}

export function agentServer(entry: string): McpServer {
  // The entry has a key, so no login is ever written there.
  const logins = path.join(os.tmpdir(), "codemode-agent-server");
  const server = parseServer(JSON.parse(entry), logins);
  if (server === undefined) throw new Error("The entry of the agent is not an MCP server.");
  return { ...server, isOfAgent: true };
}
