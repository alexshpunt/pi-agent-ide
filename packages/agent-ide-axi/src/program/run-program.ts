import { SCRIPT_TOOL } from "#src/codemode/script-tool.ts";

const USAGE = `Usage: agent-ide-axi <command>

  ${SCRIPT_TOOL}   Runs a script from the standard input. --help shows the guide for scripts.
  mcp        Serves the tool ${SCRIPT_TOOL} over MCP on the standard input and output.

Example of an MCP configuration:
  { "mcpServers": { "axi": { "command": "agent-ide-axi", "args": ["mcp"] } } }
`;

export async function runProgram(
  command: string | undefined,
  args: readonly string[],
): Promise<void> {
  if (command === "mcp") {
    const { serveMcp } = await import("./mcp-server.ts");
    await serveMcp();
  } else if (command === SCRIPT_TOOL) {
    const { runScriptCommand } = await import("./script-command.ts");
    process.exitCode = await runScriptCommand(args);
  } else if (command === undefined || ["help", "--help", "-h"].includes(command)) {
    process.stdout.write(USAGE);
  } else {
    process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
    process.exitCode = 2;
  }
}
