import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  assistantMessage,
  getToolResultMessage,
  PiIntegrationTest,
  testArtifactsDir,
  text,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { PiRun } from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { runScripts } from "#integration/support/run-script.ts";

const testFile = import.meta.filename;
const collapsed = "tests/integration/fixtures/codemode-presentation-probe.ts";

// The panels of the IDE are optional. The view and the data of Codemode itself are not.
test.each([
  { preference: undefined, visible: false },
  { preference: "on", visible: true },
])("with ui.codemode=$preference the diff of an edit is visible: $visible", async (example) => {
  await withTempWorkspace(async (cwd) => {
    const settings = {
      disabled: ["ide.lsp", "ide.lint"],
      preferences: { "ui.codemode": example.preference },
    };
    const { run, outputs, failed } = await runScripts({
      testFile,
      cwd,
      extensions: [collapsed],
      files: {
        "note.txt": "ide body marker\n",
        ".pi/pi-agent-ide/extensions.json": JSON.stringify(settings),
      },
      scripts: [
        '// SCRIPT_MARKER\nawait edit("note.txt", old => old.toUpperCase()); text("OUTPUT_MARKER");',
      ],
    });
    expect(failed, outputs[0]).toEqual([false]);
    expect(outputs[0]).toContain("OUTPUT_MARKER");
    expect(run.tuiRenderedOutput).toContain("✓ edit");
    expect(run.tuiRenderedOutput).toContain("SCRIPT_MARKER");
    expect(run.tuiRenderedOutput).toContain("OUTPUT_MARKER");
    expect(run.tuiRenderedOutput.includes("IDE BODY MARKER")).toBe(example.visible);
    expect(run.terminalOutput).not.toContain("\x1b[3J");
    if (example.visible) return;

    // The session keeps the diff, and an expanded view shows it.
    const session = path.join(cwd, "saved.jsonl");
    await writeFile(session, (await PiRun.open(run.artifacts.run)).session ?? "");
    const expanded = await new PiIntegrationTest({
      testName: "compact-codemode-expanded-history",
      artifactsDir: testArtifactsDir(testFile),
      cwd,
      rawMode: false,
      isolateUserResources: true,
      extensions: [
        path.resolve("src/pi-agent-ide.ts"),
        "builtin:codemode",
        path.resolve("tests/integration/fixtures/restore-tool-history.ts"),
      ],
      tools: ["edit", "codemode"],
      environment: {
        IDE_RESTORE_SESSION: session,
        IDE_HISTORY_EXPANDED: "1",
        IDE_HISTORY_THEME: "light",
      },
      conversation: [assistantMessage([text("Restored")])],
    }).run("/restore-tool-history");
    expect(expanded.tuiRenderedOutput).toContain("IDE BODY MARKER");
    expect(await readFile(path.join(cwd, "note.txt"), "utf8")).toBe("IDE BODY MARKER\n");
  });
});

test.each([false, true])("hidden panels keep errors with caught=%s", async (caught) => {
  await withTempWorkspace(async (cwd) => {
    const { run, failed } = await runScripts({
      testFile,
      cwd,
      extensions: [collapsed],
      scripts: [`await read("missing.txt")${caught ? '.catch(() => text("caught"))' : ""};`],
    });
    expect(failed).toEqual([!caught]);
    expect(run.tuiRenderedOutput).toContain("✗ read");
    expect(run.tuiRenderedOutput).toContain("missing.txt");
    expect(getToolResultMessage(run, "script-0").nestedCalls).toMatchObject({
      complete: true,
      calls: [{ name: "read", arguments: { path: "missing.txt" }, status: "error" }],
    });
  });
});
