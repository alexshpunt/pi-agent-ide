import { SCRIPT_TOOL } from "#src/codemode/script-tool.ts";

const USAGE = `Usage: agent-ide-axi <command>

  ${SCRIPT_TOOL}   Runs a script from the standard input. --help shows the guide for scripts.
  mcp        Serves the tool ${SCRIPT_TOOL} over MCP on the standard input and output.
  check      Ends with code 0 if scripts work on this machine.
  mcp-servers check|login|logout <id>
             Connects to an MCP server of the list in CODEMODE_MCP_SERVERS and gives its state as JSON.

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
  } else if (command === "check") {
    const { runCheckCommand } = await import("./check-command.ts");
    process.exitCode = await runCheckCommand();
  } else if (command === "mcp-servers") {
    const { runMcpServersCommand } = await import("./mcp-servers-command.ts");
    // Open connections would keep the process alive.
    process.exit(await runMcpServersCommand(args));
  } else if (command === "describe") {
    // Only `describeInProcess` of this program calls it, so the help does not name it.
    const { runDescribeCommand } = await import("./describe-command.ts");
    // The modules keep their files and connections open.
    process.exit(await runDescribeCommand(args));
  } else if (command === undefined || ["help", "--help", "-h"].includes(command)) {
    process.stdout.write(USAGE);
  } else {
    process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
    process.exitCode = 2;
  }
}
