import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";

const testFile = import.meta.filename;
const read = (cwd: string, file: string) => readFile(path.join(cwd, file), "utf8");

async function writeProgram(cwd: string, name: string, script: string): Promise<string> {
  const file = path.join(cwd, "node_modules/.bin", name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `#!/usr/bin/env node\n${script}`);
  await chmod(file, 0o755);
  return file;
}

const CARGO = '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2024"\n';

test("rustfmt formats an edited file and nothing else", async () => {
  await withTempWorkspace(async (cwd) => {
    const child = 'pub fn child(){println!("unchanged");}\n';
    const own = 'fn main(){\n    let value=1;\n    println!("{}", value);\n}\n';
    const { outputs } = await runScripts({
      testFile,
      cwd,
      disabled: ["ide.lsp"],
      files: {
        "Cargo.toml": CARGO,
        "src/main.rs":
          "mod sub;\n\nfn main() {\n    if let Some(x) = Some(1)\n        && x > 0\n    {}\n}\n",
        "src/sub.rs": child,
        "src/own.rs": own,
      },
      scripts: [
        `await edit("src/main.rs", text => text.replace("x > 0", "x>1"));
await edit("src/own.rs", text => text.replace("value=1", "value=2"));
return await read("src/main.rs");`,
      ],
    });
    expect(await read(cwd, "src/main.rs"), outputs[0]).toContain("&& x > 1");
    expect(await read(cwd, "src/sub.rs")).toBe(child);
    // A file in another style keeps it.
    expect(await read(cwd, "src/own.rs")).toBe(own.replace("value=1", "value=2"));
  });
}, 120_000);

test("a program runs after an edit only when the project uses it", async () => {
  const linter = `require("node:fs").writeFileSync("ruff-ran", process.env.RUFF_CACHE_DIR ?? "");`;
  for (const configured of [false, true])
    await withTempWorkspace(async (cwd) => {
      await writeProgram(cwd, "ruff", linter);
      const { outputs } = await runScripts({
        testFile,
        cwd,
        disabled: ["ide.lsp"],
        files: { "routes.py": "value = 1\n", ...(configured ? { "ruff.toml": "\n" } : {}) },
        scripts: ['await edit("routes.py", text => text.replace("1", "2"));', "return 1;"],
      });
      expect(await read(cwd, "routes.py"), outputs[0]).toBe("value = 2\n");
      const ran = await read(cwd, "ruff-ran").catch(() => undefined);
      expect(ran !== undefined).toBe(configured);
      if (ran !== undefined) expect(path.relative(cwd, ran)).toMatch(/^\.\./u);
    });
}, 180_000);

test("a linter with an unreadable answer does not disturb an edit", async () => {
  await withTempWorkspace(async (cwd) => {
    const { run, outputs, failed } = await runScripts({
      testFile,
      cwd,
      disabled: ["ide.lsp", "ide.formatter"],
      files: {
        "a.ts": "export const value = 1;\n",
        ".pi/pi-agent-ide/linters.json": JSON.stringify({
          version: 1,
          linters: {
            oxlint: {
              extensions: [".ts"],
              check: {
                command: [process.execPath, "-e", "console.log('no SARIF'); process.exitCode = 1"],
                successExitCodes: [0, 1],
              },
              diagnostics: { format: "sarif" },
            },
          },
        }),
      },
      scripts: ['await edit("a.ts", text => text.replace("1", "2"));'],
    });
    expect(failed).toEqual([false]);
    expect(await read(cwd, "a.ts"), outputs[0]).toBe("export const value = 2;\n");
    expect(run.tuiRenderedOutput).not.toContain("SyntaxError");
  });
}, 120_000);

test("the agent gets the errors that its edit made, and not the old ones", async () => {
  await withTempWorkspace(async (cwd) => {
    const { run, outputs } = await runScripts({
      testFile,
      cwd,
      disabled: ["ide.lint", "ide.formatter"],
      files: {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { noEmit: true, strict: true },
          include: ["*.ts"],
        }),
        "a.ts": 'export const old: number = "old";\nexport const value = 1;\n',
        ".pi/pi-agent-ide/lsp-servers.json": JSON.stringify({
          version: 1,
          servers: {
            "typescript-language-server": {
              command: [path.resolve("node_modules/.bin/tsc"), "--lsp", "--stdio"],
              rootMarkers: ["tsconfig.json"],
              languages: { typescript: { extensions: [".ts"] } },
              capabilities: ["diagnostics"],
            },
          },
        }),
      },
      scripts: [
        'await edit("a.ts", text => text.replace("value = 1", "value: string = 1"));',
        'await bash("sleep 9"); return "waited";',
      ],
    });
    const seen = JSON.stringify(run.providerRequests.at(-1)?.messages);
    expect(seen, outputs.join("\n")).toContain("a.ts:2");
    expect(seen).toContain("2322");
    expect(seen).not.toContain("a.ts:1:");
  });
}, 120_000);

test.each([
  {
    edit: "changes a parameter",
    script: `await edit("price.ts", text => text
  .replace("tax: number", "tax: string").replace("+ tax", "+ Number(tax)"));`,
    line: 3,
  },
  {
    edit: "renames an export",
    script: 'await edit("price.ts", text => text.replace("function total", "function sum"));',
    line: 1,
  },
])(
  "the agent hears of the error in another file when its edit $edit",
  async ({ script, line }) => {
    await withTempWorkspace(async (cwd) => {
      const { run, outputs } = await runScripts({
        testFile,
        cwd,
        disabled: ["ide.lint", "ide.formatter"],
        files: {
          "tsconfig.json": JSON.stringify({
            compilerOptions: {
              noEmit: true,
              strict: true,
              module: "esnext",
              allowImportingTsExtensions: true,
            },
            include: ["*.ts"],
          }),
          "price.ts":
            "export function total(price: number, tax: number): number {\n  return price + tax;\n}\n",
          "shop.ts": 'import { total } from "./price.ts";\n\nexport const bill = total(100, 20);\n',
          "unrelated.ts": 'export const wrong: number = "old";\n',
          ".pi/pi-agent-ide/lsp-servers.json": JSON.stringify({
            version: 1,
            servers: {
              "typescript-language-server": {
                command: [path.resolve("node_modules/.bin/tsc"), "--lsp", "--stdio"],
                rootMarkers: ["tsconfig.json"],
                languages: { typescript: { extensions: [".ts"] } },
                capabilities: ["diagnostics", "symbols"],
              },
            },
          }),
        },
        scripts: [script, 'await bash("sleep 15"); return "waited";'],
      });
      const seen = JSON.stringify(run.providerRequests.at(-1)?.messages);
      expect(seen, outputs.join("\n")).toContain(`shop.ts:${line} `);
      expect(seen).not.toContain("unrelated.ts");
    });
  },
  120_000,
);

test.each([true, false])(
  "the setting noPostProcessing=%s decides about formatting",
  async (off) => {
    await withTempWorkspace(async (cwd) => {
      const { outputs } = await runScripts({
        testFile,
        cwd,
        extensions: ["tests/integration/fixtures/runtime-options.ts"],
        files: {
          "a.fixture": "old\n",
          ".pi/pi-agent-ide/extensions.json": JSON.stringify({ noPostProcessing: off }),
        },
        scripts: ['await edit("a.fixture", () => "new   \\n");'],
      });
      expect(await read(cwd, "a.fixture"), outputs[0]).toBe(off ? "new   \n" : "new\n");
    });
  },
  120_000,
);
