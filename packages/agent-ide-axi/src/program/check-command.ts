import { execFile } from "node:child_process";
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { preparePrivateDirectory, privateDirectory, shortHash } from "#src/core/private-socket.ts";
import { chatClient, VERSION } from "./chat-client.ts";

/** Nobody needs the background process after the check. */
const IDLE_MS = 1000;

/**
 * Runs a script with a command in a background process of its own and gives the exit code. The program
 * around the agent asks this before it takes the own tools of the agent away.
 */
export function runCheckCommand(): Promise<number> {
  return exitCode(checkScripts);
}

/** Checks that the installed Codex lets this program run its scripts, and gives the exit code. */
export function runCheckCodexCommand(): Promise<number> {
  return exitCode(checkCodexOnce);
}

/** Checks that the server in `CODEMODE_AGENT_SERVER` has its tools, and gives the exit code. */
export function runCheckAgentServerCommand(): Promise<number> {
  return exitCode(checkAgentServer);
}

async function exitCode(check: () => Promise<void>): Promise<number> {
  try {
    await check();
    return 0;
  } catch (error) {
    const reason = `${(error as Error).message}\n`;
    // Windows writes to a pipe later, and the process can end right after this.
    await new Promise((resolve) => process.stderr.write(reason, resolve));
    return 1;
  }
}

async function checkScripts(): Promise<void> {
  const shell = process.platform === "win32" ? "powershell" : "bash";
  const script = `return (await ${shell}("echo works")).output`;
  const { content, isError } = await chatClient("check", { idleMs: IDLE_MS }).run(script);
  const text = content.map((item) => (item.type === "text" ? item.text.trim() : "")).join("\n");
  if (isError || text !== "works") throw new Error(`The script of the check gave: ${text}`);
}

async function checkAgentServer(): Promise<void> {
  const { agentEntry } = await import("#src/mcp-servers/servers-file.ts");
  const { agentServer } = await import("#src/mcp-servers/agent-server.ts");
  const { connect } = await import("#src/mcp-servers/connection.ts");
  const entry = agentEntry();
  if (entry === undefined)
    throw new Error("CODEMODE_AGENT_SERVER must have the entry of a server.");
  const server = agentServer(entry);
  const { client, close } = await connect(server, { cwd: process.cwd() });
  try {
    const names = new Set((await client.listTools()).map(({ name }) => name));
    const missing = [...(server.onlyTools ?? [])].filter((name) => !names.has(name));
    if (missing.length > 0) throw new Error(`${server.name} has no ${missing.join(", ")}.`);
  } finally {
    await close();
  }
}

/** The check takes seconds, so each version of Codex and of this program gets it once. */
async function checkCodexOnce(): Promise<void> {
  const { checkCodex } = await import("#src/codex/check-codex.ts");
  const { codexCommand } = await import("#src/codex/real-codex.ts");
  const [program, ...args] = codexCommand();
  // The adapter of Codex takes the long form for itself.
  const { stdout } = await promisify(execFile)(program, [...args, "-V"]);
  const directory = privateDirectory("agent-ide-axi");
  await preparePrivateDirectory(directory);
  const passed = path.join(directory, `${shortHash(`${VERSION} ${stdout}`)}.codex-works`);
  if (await stat(passed).catch(() => undefined)) return;

  const environment = { ...process.env };
  // The chat and the terminal around this check are not a part of it.
  for (const name of ["CODEMODE_CALLS_SOCKET", "HC_TERMINAL_ID"]) delete environment[name];
  const [, main = ""] = process.argv;
  const command = [process.execPath, ...process.execArgv, main, "codex"] as const;
  await checkCodex({ command, environment });
  await writeFile(passed, "");
}
