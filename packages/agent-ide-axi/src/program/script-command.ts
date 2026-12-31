import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import { parseArgs } from "node:util";

import type { ScriptContent } from "#src/codemode/run-script.ts";
import { SCRIPT_TOOL } from "#src/codemode/script-tool.ts";
import { chatClient, terminalChat } from "./chat-client.ts";
import { describeInProcess } from "./describe-command.ts";

const GUIDE = `Usage: ${SCRIPT_TOOL} [--chat <name>] <<'EOF'
<script>
EOF

The exit code is 1 when the script fails. An image goes to a file, and the output has its path.
Scripts with the same chat and folder share \`store\` and terminals. The default chat is the terminal
of Circus, or else the folder.

`;

/** Runs the script from the standard input and gives the exit code. */
export async function runScriptCommand(args: readonly string[]): Promise<number> {
  let options: { help?: boolean | undefined; chat?: string | undefined };
  try {
    options = parseArgs({
      args: [...args],
      options: { help: { type: "boolean", short: "h" }, chat: { type: "string" } },
    }).values;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  const code = options.help === true || process.stdin.isTTY ? "" : await readText(process.stdin);
  if (code.trim() === "") {
    process.stdout.write(`${GUIDE}\n${await describeInProcess("results")}\n`);
    return 0;
  }

  const chat = options.chat === undefined ? terminalChat() : `name ${options.chat}`;
  try {
    const { content, isError } = await chatClient(chat ?? "folder").run(code);
    for (const item of content) process.stdout.write(`${(await printable(item)).trimEnd()}\n`);
    return isError ? 1 : 0;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }
}

async function printable(item: ScriptContent): Promise<string> {
  if (item.type === "text") return item.text;
  const extension = item.mimeType.replace(/^image\//, "");
  const file = path.join(os.tmpdir(), `${SCRIPT_TOOL}-${randomUUID()}.${extension}`);
  await writeFile(file, Buffer.from(item.data, "base64"), { mode: 0o600 });
  return `[image: ${file}]`;
}
