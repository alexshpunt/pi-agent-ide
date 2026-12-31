/** The program around the agent keeps the list of the user in this file. */
const FILE_VARIABLE = "CODEMODE_MCP_SERVERS";

/** The file with the list, or undefined when the program around the agent has none. */
export function serversFile(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[FILE_VARIABLE] || undefined;
}
