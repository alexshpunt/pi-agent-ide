import { mkdir, readFile, writeFile } from "node:fs/promises";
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

interface Step {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, JsonValue>;
}

async function run(cwd: string, name: string, tools: string[], steps: Step[]) {
  await mkdir(path.join(cwd, ".pi-agent"), { recursive: true });
  return new PiIntegrationTest({
    testName: name,
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    transport: "rpc",
    rawMode: false,
    environment: { PI_CODING_AGENT_DIR: path.join(cwd, ".pi-agent") },
    extensions: [
      path.resolve("tests/integration/fixtures/issued-reference-provider.ts"),
      path.resolve("src/pi-agent-ide.ts"),
    ],
    tools,
    conversation: [
      ...steps.map((step) =>
        assistantMessage([toolCall({ ...step, delayMs: 0 })], { stopReason: "toolUse" }),
      ),
      assistantMessage([text("Done", { delayMs: 0 })]),
    ],
  }).run("Use an all-match anchor after the file changed.");
}

test("a limited Search result cannot authorize an all-match edit", async () => {
  await withTempWorkspace(async (cwd) => {
    const source = "const value = 1;\nconst other = value + value;\n";
    await writeFile(path.join(cwd, "note.ts"), source);
    const result = await run(
      cwd,
      "all-match-limited",
      ["ast_search", "replace"],
      [
        {
          id: "found",
          name: "ast_search",
          arguments: { path: "note.ts", pattern: "value", limit: 1 },
        },
        {
          id: "rename",
          name: "replace",
          // A limited result prints no all-anchor; agents write one from its numbered anchors.
          arguments: { path: "$issued-searchid:found:all:match", text: "amount" },
        },
      ],
    );
    expect(getToolExecution(result, "rename").isError).toBe(true);
    expect(getToolResultText(result, "rename")).not.toContain("const other");
    expect(await readFile(path.join(cwd, "note.ts"), "utf8")).toBe(source);
  });
}, 120_000);
