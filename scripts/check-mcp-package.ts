#!/usr/bin/env node

/**
 * Checks the installed MCP server as an agent uses it: an edit, a command and a background command.
 * It needs only Node.js, so it also runs where this repository has no dependencies.
 * Usage: check-mcp-package.ts <command> [argument...]
 */
import { strictEqual } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

interface Message {
  readonly id?: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface Answer {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly message: string };
}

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
const ended = new Promise((resolve) => server.once("close", resolve));
const waiting = new Map<number | undefined, (answer: Answer) => void>();
createInterface({ input: server.stdout }).on("line", (line) => {
  const message = JSON.parse(line) as Answer;
  waiting.get(message.id)?.(message);
});
let lastId = 0;
const send = (message: Message) =>
  server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const request = async (method: string, params: Message["params"]): Promise<unknown> => {
  const id = ++lastId;
  const answer = new Promise<Answer>((resolve) => waiting.set(id, resolve));
  send({ id, method, params });
  const { result, error } = await answer;
  if (error !== undefined) throw new Error(`${method}: ${error.message}`);
  return result;
};

const limit = setTimeout(() => {
  console.error("The server did not answer in two minutes.");
  process.exit(1);
}, 120_000);
await request("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "check", version: "1" },
});
send({ method: "notifications/initialized" });
const { tools } = (await request("tools/list", {})) as {
  readonly tools: readonly { name: string }[];
};
strictEqual(tools.map(({ name }) => name).join(), "codemode");
const { content, isError } = (await request("tools/call", {
  name: "codemode",
  arguments: { code: SCRIPT },
})) as { readonly content: readonly { text: string }[]; readonly isError?: boolean };
const text = content.map((item) => item.text).join("\n");
strictEqual(isError ?? false, false, text);
strictEqual(text.includes("42 42"), true, text);
strictEqual(readFileSync(path.join(folder, "sum.js"), "utf8").includes("a + b"), true);
clearTimeout(limit);

server.stdin.end();
await ended;
// The background process ends a few seconds after the server. Windows keeps the folder until then, and
// this also shows that the process does end.
for (let tries = 30; ; tries--) {
  try {
    rmSync(folder, { recursive: true, force: true });
    break;
  } catch (error) {
    if (tries === 0) throw error;
    await delay(1000);
  }
}
console.log("The MCP server works.");
