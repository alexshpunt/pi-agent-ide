/** The program around the agent keeps the list of the user in this file. */
const FILE_VARIABLE = "CODEMODE_MCP_SERVERS";
/** The agent gives its own tools as an MCP server. The variable has an entry as in the list. */
const AGENT_VARIABLE = "CODEMODE_AGENT_SERVER";

/** The file with the list, or undefined when the program around the agent has none. */
export function serversFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[FILE_VARIABLE] || undefined;
}

/** The entry of the agent as JSON, or undefined when it gives no tools to scripts. */
export function agentEntry(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[AGENT_VARIABLE] || undefined;
}
