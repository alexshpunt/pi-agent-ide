#!/usr/bin/env node

/**
 * Checks the plugin for OpenCode in an installed package: this program loads it as OpenCode does and
 * calls its tool. It needs only Node.js.
 * Usage: check-opencode-plugin.ts <folder of the package>
 */
import { deepStrictEqual, match } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { limitTime, waitingCommand } from "#scripts/mcp-check-client.ts";
import type { OpenCodePlugin, OpenCodeTool, ToolOptions } from "#library/opencode/plugin-api.ts";

const [folder] = process.argv.slice(2);
if (folder === undefined) throw new Error("Usage: check-opencode-plugin.ts <folder>");
const root = path.resolve(folder);
const { exports } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
  readonly exports: Readonly<Record<string, string>>;
};
const entry = pathToFileURL(path.join(root, exports["./server"] ?? "")).href;
const { default: plugin } = (await import(entry)) as { readonly default: OpenCodePlugin };
const cwd = mkdtempSync(path.join(os.tmpdir(), "agent-ide-check-"));

limitTime();
const tools = new Map<string, { readonly options?: ToolOptions }>([
  ["shell", { options: { codemode: false } }],
  ["webfetch", { options: { codemode: false } }],
  ["opencode_models", { options: { namespace: "opencode", codemode: true } }],
  ["docs_search", { options: { namespace: "docs", codemode: true } }],
]);
let wake: (text: string) => void;
const woken = new Promise<string>((resolve) => (wake = resolve));
await plugin.setup({
  location: { directory: cwd },
  tool: {
    async transform(change) {
      change({
        list: () => [...tools].map(([id, tool]) => ({ id, name: id, ...tool })),
        add: (tool) => void tools.set(tool.name, tool),
        update: (id, edit) => edit(tools.get(id) ?? {}),
        remove: (id) => void tools.delete(id),
      });
    },
  },
  session: {
    async synthetic({ sessionID, text }) {
      wake(`${sessionID}: ${text}`);
    },
  },
});
deepStrictEqual(
  [...tools].map(([id, { options }]) => [id, options?.codemode]),
  [
    ["webfetch", false],
    ["docs_search", false],
    ["codemode", false],
  ],
);

const { execute } = tools.get("codemode") as OpenCodeTool;
const context = { sessionID: "check", signal: new AbortController().signal };
const { content } = await execute({ code: `${waitingCommand(cwd)} return "started";` }, context);
deepStrictEqual(content, [{ type: "text", text: "started" }]);
writeFileSync(path.join(cwd, "go"), "");
match(await woken, /^check: [^]*\n42$/u);

console.log("The plugin for OpenCode works.");
// The background process of the chat ends with this one. Windows keeps the folder until then.
if (process.platform !== "win32") rmSync(cwd, { recursive: true, force: true });
process.exit(0);
