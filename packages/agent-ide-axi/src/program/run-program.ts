import { SCRIPT_TOOL } from "#src/codemode/script-tool.ts";

const USAGE = `Usage: agent-ide <command>

  mcp        Serves the tool ${SCRIPT_TOOL} over MCP on the standard input and output.
  ${SCRIPT_TOOL}   Runs a script from the standard input. --help shows the guide for scripts.
             --codex-hooks gives news and diffs to the hooks of Codex.
  codex-hook The hook of Codex for PostToolUse, Stop and Interrupt.
  check      Ends with code 0 if scripts work on this machine.

Example of an MCP configuration:
  { "mcpServers": { "agent-ide": { "command": "agent-ide", "args": ["mcp"] } } }

Commands for a program around the agent, such as Circus:
  check-agent-server
             Ends with code 0 if the MCP server in CODEMODE_AGENT_SERVER works and has its tools.
  check-codex
             Ends with code 0 if this Codex can run its scripts with \`codex\`.
  codex <args>
             Runs Codex. Its app-server gets ${SCRIPT_TOOL} in place of its own script tool, shell and
             tool for files. CODEMODE_CODEX can have the command of Codex, as a JSON array.
  mcp-servers check|login|logout <id>
             Connects to an MCP server of the list in CODEMODE_MCP_SERVERS and gives its state as JSON.
`;

export async function runProgram(
  command: string | undefined,
  args: readonly string[],
): Promise<void> {
  if (command === "mcp") {
    const { serveMcp } = await import("./mcp-server.ts");
    await serveMcp({
      hooks: args.includes("--claude-plugin")
        ? "claude-code"
        : args.includes("--codex-hooks")
          ? "codex"
          : undefined,
    });
  } else if (command === "claude-hook") {
    // Only the plugin calls it, so the help does not name it.
    const { runClaudeHookCommand } = await import("./claude-hook-command.ts");
    process.exitCode = await runClaudeHookCommand();
  } else if (command === "codex-hook") {
    const { runCodexHookCommand } = await import("./codex-hook-command.ts");
    await runCodexHookCommand();
  } else if (command === SCRIPT_TOOL) {
    const { runScriptCommand } = await import("./script-command.ts");
    process.exitCode = await runScriptCommand(args);
  } else if (command === "check") {
    const { runCheckCommand } = await import("./check-command.ts");
    process.exitCode = await runCheckCommand();
  } else if (command === "check-agent-server") {
    const { runCheckAgentServerCommand } = await import("./check-command.ts");
    // Open connections would keep the process alive.
    process.exit(await runCheckAgentServerCommand());
  } else if (command === "check-codex") {
    const { runCheckCodexCommand } = await import("./check-command.ts");
    process.exitCode = await runCheckCodexCommand();
  } else if (command === "codex") {
    const { runCodexCommand } = await import("./codex-command.ts");
    // The input and the connections of the scripts can stay open.
    process.exit(await runCodexCommand(args));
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
