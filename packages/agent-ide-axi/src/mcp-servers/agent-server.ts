import os from "node:os";
import path from "node:path";

import { Type } from "typebox";
import { Value } from "typebox/value";

import { type McpServer, parseServer } from "./server-list.ts";

/** A server can have more tools than those for scripts, such as a shell of its own. */
const toolsSchema = Type.Object({ only_tools: Type.Optional(Type.Array(Type.String())) });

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
  const parsed: unknown = JSON.parse(entry);
  const server = parseServer(parsed, logins);
  if (server === undefined || !Value.Check(toolsSchema, parsed))
    throw new Error("The entry of the agent is not an MCP server.");
  const { only_tools: onlyTools } = parsed;
  return {
    ...server,
    isOfAgent: true,
    ...(onlyTools !== undefined && { onlyTools: new Set(onlyTools) }),
  };
}
