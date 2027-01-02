#!/usr/bin/env node

/**
 * Checks the hooks for Codex in an installed package: this program starts the server and the hooks as
 * Codex does, and a stand-in for Codex takes the message that wakes it. It needs only Node.js.
 * Usage: check-codex-hooks.ts <folder of the package>
 */
import { deepStrictEqual, match, strictEqual } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

import {
  connectServer,
  limitTime,
  removeFolder,
  waitForFile,
  waitingCommand,
} from "#scripts/mcp-check-client.ts";

const [folder] = process.argv.slice(2);
if (folder === undefined) throw new Error("Usage: check-codex-hooks.ts <folder>");
const main = path.resolve(folder, "dist/main.js");
const cwd = mkdtempSync(path.join(os.tmpdir(), "agent-ide-check-"));
const session = randomUUID();
const queued = path.join(cwd, "queued.json");

mkdirSync(path.join(cwd, "codex/bin"), { recursive: true });
writeFileSync(path.join(cwd, "codex/package.json"), '{ "type": "commonjs" }');
writeFileSync(
  path.join(cwd, "codex/bin/codex.js"),
  `const { renameSync, writeFileSync } = require("node:fs");
writeFileSync("queued.part", JSON.stringify(process.argv.slice(2)));
renameSync("queued.part", ${JSON.stringify(queued)});`,
);

limitTime();
const client = await connectServer(
  spawn(process.execPath, [main, "mcp", "--codex-hooks"], {
    cwd,
    stdio: ["pipe", "pipe", "inherit"],
  }),
);
await client.run(`await write("a.txt", "first\\n"); ${waitingCommand(cwd)}`, {
  callId: "check",
  sessionId: session,
});

const { systemMessage } = JSON.parse(runHook("PostToolUse", { tool_use_id: "check" })) as {
  readonly systemMessage: string;
};
strictEqual(stripVTControlCharacters(systemMessage).trim(), "a.txt  new, +1\n1 + first");
strictEqual(runHook("Stop"), "");
writeFileSync(path.join(cwd, "go"), "");
await waitForFile(queued);
const message = JSON.parse(readFileSync(queued, "utf8")) as readonly string[];
deepStrictEqual(message.slice(0, -1), ["queue", "--thread", session, "--message"]);
match(message.at(-1) ?? "", /\n42$/u);

await client.close();
await removeFolder(cwd);
console.log("The hooks for Codex work.");

function runHook(event: string, input: Record<string, unknown> = {}): string {
  const { stdout, stderr, status } = spawnSync(process.execPath, [main, "codex-hook"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CODEX_MANAGED_PACKAGE_ROOT: path.join(cwd, "codex") },
    input: JSON.stringify({ hook_event_name: event, session_id: session, ...input }),
  });
  strictEqual(status, 0, stderr);
  return stdout;
}
