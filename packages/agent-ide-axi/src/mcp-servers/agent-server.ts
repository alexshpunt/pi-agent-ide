import os from "node:os";
import path from "node:path";

import { type McpServer, parseServer } from "./server-list.ts";

/**
 * The program around the agent gives its own tools as an MCP server, with an entry as in the list of
 * the user.
 */
const ENTRY_VARIABLE = "CODEMODE_AGENT_SERVER";

/** The server with the own tools of the agent, or undefined when it gives none to scripts. */
export function agentServer(env: NodeJS.ProcessEnv = process.env): McpServer | undefined {
  const text = env[ENTRY_VARIABLE];
  if (!text) return undefined;
  // It has a key in its entry, so no login is ever written there.
  const logins = path.join(os.tmpdir(), "codemode-agent-server");
  const server = parseServer(JSON.parse(text), logins);
  if (server === undefined) throw new Error(`${ENTRY_VARIABLE} is not an MCP server.`);
  return { ...server, isOfAgent: true };
}
