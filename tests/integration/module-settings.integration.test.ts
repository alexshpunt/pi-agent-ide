import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";

const testFile = import.meta.filename;

test.each([true, false])(
  "a removed module in the settings does not matter, and LSP disabled=%s decides about lsp",
  async (disabled) => {
    await withTempWorkspace(async (cwd) => {
      const { outputs, failed } = await runScripts({
        testFile,
        cwd,
        disabled: ["removed.module", ...(disabled ? ["ide.lsp"] : [])],
        files: {
          "tsconfig.json": JSON.stringify({ include: ["*.ts"] }),
          "source.ts": "export class Example {}\n",
        },
        scripts: [
          'return await read("source.ts");',
          `const symbols = await lsp("textDocument/documentSymbol", { textDocument: { uri: "source.ts" } });
return symbols.map(({ name }) => name);`,
        ],
      });
      expect(failed, outputs.join("\n")).toEqual([false, disabled]);
      expect(outputs[0]).toContain("Example");
      if (!disabled) expect(outputs[1]).toContain("Example");
    });
  },
  120_000,
);

const command = [
  "node",
  "-e",
  'const fs=require("node:fs"); const file=process.argv[1]; fs.writeFileSync(file, fs.readFileSync(file,"utf8").replace("value=2","value = 2"));',
  "{file}",
];

test.each([
  { settings: {}, formats: true },
  { settings: { disabled: ["ide.formatter"] }, formats: false },
  { settings: { flags: { "pi-agent-ide-no-post-processing": true } }, formats: false },
])(
  "the formatter runs with $settings: $formats",
  async ({ settings, formats }) => {
    await withTempWorkspace(async (cwd) => {
      const { outputs, failed } = await runScripts({
        testFile,
        cwd,
        files: {
          ".pi/pi-agent-ide/extensions.json": JSON.stringify(settings),
          ".pi/pi-agent-ide/formatters.json": JSON.stringify({
            version: 1,
            formatters: {
              fixture: { extensions: [".fixture"], run: { command }, output: "in-place" },
            },
          }),
        },
        scripts: ['await write("note.fixture", "value=2\\n");'],
      });
      expect(failed, outputs[0]).toEqual([false]);
      expect(await readFile(path.join(cwd, "note.fixture"), "utf8")).toBe(
        formats ? "value = 2\n" : "value=2\n",
      );
    });
  },
  120_000,
);
