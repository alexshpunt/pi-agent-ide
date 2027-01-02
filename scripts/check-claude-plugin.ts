#!/usr/bin/env node

/**
 * Checks the Claude Code plugin in an installed package: this program starts the server and the hooks
 * as Claude Code does. It needs only Node.js.
 * Usage: check-claude-plugin.ts <folder of the package>
 */
import { deepStrictEqual, strictEqual } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import { connectServer, limitTime, removeFolder } from "#scripts/mcp-check-client.ts";

interface Command {
  readonly command: string;
  readonly args: readonly string[];
}

interface Plugin {
  readonly mcpServers: Readonly<Record<string, Command>>;
  readonly hooks: Readonly<Record<string, readonly { readonly hooks: readonly Command[] }[]>>;
}

const [folder] = process.argv.slice(2);
if (folder === undefined) throw new Error("Usage: check-claude-plugin.ts <folder>");
const root = path.resolve(folder);
const plugin = JSON.parse(
  readFileSync(path.join(root, ".claude-plugin/plugin.json"), "utf8"),
) as Plugin;
const argumentsOf = ({ args }: Command) =>
  args.map((arg) => arg.replace("${CLAUDE_PLUGIN_ROOT}", root));
const cwd = mkdtempSync(path.join(os.tmpdir(), "agent-ide-check-"));

// The command ends only after the script, also on a machine where a shell starts slowly.
writeFileSync(
  path.join(cwd, "wait.cjs"),
  `const { existsSync } = require("node:fs");
const timer = setInterval(() => {
  if (!existsSync("go")) return;
  clearInterval(timer);
  console.log(6 * 7);
}, 100);`,
);

limitTime();
const [server] = Object.values(plugin.mcpServers);
if (server === undefined) throw new Error("The plugin has no server.");
const client = await connectServer(
  spawn(server.command, argumentsOf(server), { cwd, stdio: ["pipe", "pipe", "inherit"] }),
);
const shell = process.platform === "win32" ? "powershell" : "bash";
await client.run(
  `await write("a.txt", "first\\n"); await ${shell}("node wait.cjs", { background: true });`,
  { "claudecode/toolUseId": "check" },
);

const shown = runHook("PostToolUse", { tool_use_id: "check" });
const { systemMessage } = JSON.parse(shown.stdout) as { readonly systemMessage: string };
strictEqual(stripVTControlCharacters(systemMessage).trim(), "a.txt  new, +1\n1 + first");
writeFileSync(path.join(cwd, "go"), "");
const woken = runHook("Stop", {});
deepStrictEqual([woken.status, woken.stderr.includes("42")], [2, true], woken.stderr);

await client.close();
await removeFolder(cwd);
console.log("The Claude Code plugin works.");

function runHook(event: string, input: Record<string, unknown>) {
  const [hook] = plugin.hooks[event]?.[0]?.hooks ?? [];
  if (hook === undefined) throw new Error(`The plugin has no hook for ${event}.`);
  return spawnSync(hook.command, argumentsOf(hook), {
    cwd,
    encoding: "utf8",
    input: JSON.stringify({ hook_event_name: event, ...input }),
  });
}
