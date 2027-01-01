import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  type LaterNews,
  type ScriptLimits,
  scriptToolDescription,
} from "#src/codemode/script-tool.ts";
import { lspDeclaration } from "#src/lsp/lsp-declaration.build-time.ts";
import { shellDeclarations } from "#src/terminal/shell-declarations.build-time.ts";
import { tmuxDeclaration } from "#src/terminal/tmux/tmux-declaration.build-time.ts";
import { editDeclaration } from "pi-agent-text-editor/api/edit-declaration";
import { readDeclaration } from "pi-agent-read/api/read-declaration";

/** Agents wait for the list of the tools, and some of them give up after 10 seconds. */
const LIMIT_MS = 8000;

/** Writes what a model reads about the tool in the working folder. */
export async function runDescribeCommand([news, limits]: readonly string[]): Promise<number> {
  const { describeTool } = await import("#src/codemode/describe-tool.ts");
  const text = await describeTool(
    process.cwd(),
    news === "messages" ? "messages" : "results",
    (error) => process.stderr.write(`${String(error)}\n`),
    limits === "codex" ? "codex" : "usual",
  );
  // The process ends right after this, and Windows writes to a pipe later.
  await new Promise((resolve) => process.stdout.write(text, resolve));
  return 0;
}

/** The functions of the default settings, for a computer that is too busy to load the modules in time. */
export const USUAL_TOOLS = Object.entries({
  read: readDeclaration,
  edit: editDeclaration,
  bash: shellDeclarations.bash,
  tmux: tmuxDeclaration,
  lsp: lspDeclaration,
}).map(([name, description]) => ({ name, description }));

/** Runs the command in its own process, because the modules take memory until the process ends. */
export async function describeInProcess(
  news: LaterNews,
  limits: ScriptLimits = "usual",
): Promise<string> {
  const [, program = ""] = process.argv;
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [...process.execArgv, program, "describe", news, limits],
      { timeout: LIMIT_MS },
    );
    return stdout;
  } catch (error) {
    // Without the tool the agent can do nothing, and a script still tells what is wrong.
    process.stderr.write(`${(error as Error).message}\n`);
    const { serversThatAreOn } = await import("#src/codemode/describe-tool.ts");
    const servers = await serversThatAreOn(() => {});
    return scriptToolDescription(USUAL_TOOLS, news, servers, limits);
  }
}
