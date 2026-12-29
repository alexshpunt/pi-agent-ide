import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import {
  enableNativeCodemode,
  withTempWorkspace,
} from "#integration/support/pi-runtime/fixtures.ts";

const files = {
  "tsconfig.json": JSON.stringify({ include: ["*.ts"] }),
  "source.ts": "export const count = 1;\n",
  "usage.ts": '\uFEFFimport { count } from "./source";\r\nexport const value = count;\r\n',
};

/** Runs one Codemode script in a small TypeScript project with a real language server. */
async function runScript(cwd: string, script: string) {
  await enableNativeCodemode(cwd);
  for (const [file, content] of Object.entries(files))
    await writeFile(path.join(cwd, file), content);
  const run = await new PiIntegrationTest({
    testName: "codemode-lsp-function",
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    rawMode: false,
    extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
    tools: ["codemode", "lsp", "edit", "read", "bash"],
    timeoutMs: 120_000,
    conversation: [
      assistantMessage([toolCall({ id: "lsp", name: "codemode", arguments: { code: script } })], {
        stopReason: "toolUse",
      }),
      assistantMessage([text("Done.")]),
    ],
  }).run("Use the language server");
  return { output: getToolResultText(run, "lsp"), result: getToolExecution(run, "lsp") };
}

const read = (cwd: string, file: string) => readFile(path.join(cwd, file), "utf8");

test("a script renames a symbol with the answer of the language server", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `const position = { line: 0, character: 13 };
const textDocument = { uri: "source.ts" };
const places = await lsp("textDocument/references", { textDocument, position });
const change = await lsp("textDocument/rename", { textDocument, position, newName: "total" });
await edit(change);
return "places: " + places.length;`,
    );

    expect(result.isError, output).toBe(false);
    expect(output).toContain("places: 3");
    expect(await read(cwd, "source.ts")).toBe("export const total = 1;\n");
    expect(await read(cwd, "usage.ts")).toBe(
      '\uFEFFimport { total } from "./source";\r\nexport const value = total;\r\n',
    );
  });
}, 150_000);

test("changes for an older text of a file are not applied", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `const change = await lsp("textDocument/rename", {
  textDocument: { uri: "source.ts" }, position: { line: 0, character: 13 }, newName: "total",
});
await tools.bash({ command: "echo '// theirs' >> usage.ts" });
await edit(change);`,
    );

    expect(result.isError, output).toBe(true);
    expect(output).toMatch(/codemode\.js:5:/u);
    expect(await read(cwd, "source.ts")).toBe(files["source.ts"]);
    expect(await read(cwd, "usage.ts")).toBe(`${files["usage.ts"]}// theirs\n`);
  });
}, 150_000);

test("a position without a symbol gives an error with the positions of the names nearby", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await lsp("textDocument/definition", {
  textDocument: { uri: "source.ts" }, position: { line: 1, character: 14 },
});`,
    );

    expect(result.isError, output).toBe(true);
    expect(output).toContain("count at 13");
  });
}, 150_000);

test("a script gets the problems of a file from a server that only publishes them", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await write("extra.ts", "const label = 1;\\nexport const other: string = label;\\n");
const { kind, items } = await lsp("textDocument/diagnostic", { textDocument: { uri: "extra.ts" } });
return JSON.stringify([kind, items.map(({ range, code, severity }) => [range.start, range.end, code, severity])]);`,
    );

    expect(result.isError, output).toBe(false);
    expect(output).toContain(
      JSON.stringify(["full", [[{ line: 1, character: 13 }, { line: 1, character: 18 }, 2322, 1]]]),
    );
  });
}, 150_000);

test("a script gets a quick fix without sending the problem, and finds symbols", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await write("extra.ts", "export const other = count;\\n");
const textDocument = { uri: "extra.ts" };
await lsp("textDocument/didOpen", { textDocument });
const place = { line: 0, character: 21 };
const actions = await lsp("textDocument/codeAction", { textDocument, range: { start: place, end: place } });
await edit(actions.find(({ title }) => title.includes("./source")).edit);
const symbols = await lsp("workspace/symbol", { query: "value" });
return symbols.map(symbol => symbol.name);`,
    );

    expect(result.isError, output).toBe(false);
    expect(await read(cwd, "extra.ts")).toMatch(
      /^import \{ count \} from "\.\/source";\n+export const other = count;\n$/u,
    );
    expect(output).toContain("value");
  });
}, 150_000);
