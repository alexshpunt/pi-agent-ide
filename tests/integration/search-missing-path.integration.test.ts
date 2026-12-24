import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JsonValue } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { codemodeFailures } from "#integration/support/codemode-failures.ts";

const tools = {
  search: { query: "kept" },
  file_search: { pattern: "*.ts" },
  ast_search: { pattern: "const $NAME = $VALUE" },
} as const satisfies Record<string, Record<string, JsonValue>>;

const mixed = ["src", "gone"];

const code = `
const calls = ${JSON.stringify(tools)};
const report = {};
for (const [name, args] of Object.entries(calls)) {
  const value = await tools[name]({ ...args, path: ${JSON.stringify(mixed)} });
  const alone = await tools[name]({ ...args, path: "gone" });
  report[name] = { value, alone };
}
return JSON.stringify(report);
`;

test("search tools name a missing path, alone and beside one they can read", async () => {
  await withTempWorkspace(async (cwd) => {
    await mkdir(path.join(cwd, ".git"));
    await mkdir(path.join(cwd, ".pi-agent"));
    await mkdir(path.join(cwd, "src"));
    await writeFile(path.join(cwd, "src/kept.ts"), "const kept = 1;\n");
    const names = Object.keys(tools) as (keyof typeof tools)[];
    const steps = [
      ...names.flatMap((name) => [
        { id: `${name}-alone`, name, arguments: { ...tools[name], path: "gone" } },
        { id: `${name}-mixed`, name, arguments: { ...tools[name], path: mixed } },
      ]),
      { id: "script", name: "codemode", arguments: { code } },
    ];

    const result = await new PiIntegrationTest({
      testName: "search-missing-path",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      transport: "rpc",
      rawMode: false,
      environment: { PI_CODING_AGENT_DIR: path.join(cwd, ".pi-agent") },
      extensions: [
        path.resolve("tests/integration/fixtures/issued-reference-provider.ts"),
        path.resolve("src/pi-agent-ide.ts"),
        "builtin:codemode",
      ],
      tools: ["codemode", ...names],
      conversation: [
        ...steps.map((step) =>
          assistantMessage([toolCall({ ...step, delayMs: 0 })], { stopReason: "toolUse" }),
        ),
        assistantMessage([text("Done", { delayMs: 0 })]),
      ],
    }).run("Search the listed directories.");

    for (const name of names) {
      const alone = `${name}-alone`;
      expect(getToolExecution(result, alone).isError).toBe(true);
      expect(getToolResultText(result, alone)).toContain("gone");
      const beside = `${name}-mixed`;
      const output = getToolResultText(result, beside);
      expect(getToolExecution(result, beside).isError, output).toBe(false);
      expect(output).toContain("gone");
      expect(output).toContain("kept.ts");
    }
    const script = getToolResultText(result, "script");
    expect(getToolExecution(result, "script").isError, script).toBe(false);
    const failures = codemodeFailures(script);
    const returned = script.slice(0, script.length - failures.length);
    const end = returned.lastIndexOf("}") + 1;
    const report = JSON.parse(returned.slice(returned.indexOf("{"), end)) as {
      [name: string]: { value: unknown; alone: unknown };
    };
    for (const name of names) {
      // A failed IDE call resolves to no value in a script; its error follows the script's output.
      expect(report[name]?.alone).toBeNull();
      expect(failures).toContain(`${name} gone`);
    }
    for (const name of ["search", "ast_search"]) {
      expect(report[name]?.value).toMatchObject({
        complete: false,
        notices: [expect.stringContaining("gone")],
      });
    }
    // file_search's script value is a plain path list; the notice reaches the script's output.
    expect(report["file_search"]?.value).toEqual(["src/kept.ts"]);
    expect(returned.slice(end)).toContain("gone");
  });
}, 180_000);
