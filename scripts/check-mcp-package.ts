#!/usr/bin/env node

/**
 * Checks the installed MCP server as an agent uses it: an edit, a command and a background command.
 * It needs only Node.js, so it also runs where this repository has no dependencies.
 * Usage: check-mcp-package.ts <command> [argument...]
 */
import { strictEqual } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { connectServer, limitTime, removeFolder } from "#scripts/mcp-check-client.ts";

const [command, ...args] = process.argv.slice(2);
if (command === undefined) throw new Error("Usage: check-mcp-package.ts <command> [argument...]");

const shell = process.platform === "win32" ? "powershell" : "bash";
const SCRIPT = `
await edit("sum.js", (text) => text.replace("a - b", "a + b"));
const { output } = await ${shell}("node sum.js");
const { session } = await ${shell}("node sum.js", { background: true });
await tmux(\`wait-for-exit -t \${session}\`);
const later = await tmux(\`capture-pane -t \${session}\`);
return [output.trim(), later.trim()].join(" ");
`;

const folder = mkdtempSync(path.join(os.tmpdir(), "agent-ide-check-"));
writeFileSync(
  path.join(folder, "sum.js"),
  "const sum = (a, b) => a - b;\nconsole.log(sum(40, 2));\n",
);
// npm puts a .cmd file in front of the program on Windows, and only a shell starts it.
const server = spawn(command, [...args, "mcp"], {
  cwd: folder,
  shell: process.platform === "win32",
  stdio: ["pipe", "pipe", "inherit"],
});

limitTime();
const client = await connectServer(server);
strictEqual((await client.tools()).join(), "codemode");
const text = await client.run(SCRIPT);
strictEqual(text.includes("42 42"), true, text);
strictEqual(readFileSync(path.join(folder, "sum.js"), "utf8").includes("a + b"), true);

await client.close();
await removeFolder(folder);
console.log("The MCP server works.");
