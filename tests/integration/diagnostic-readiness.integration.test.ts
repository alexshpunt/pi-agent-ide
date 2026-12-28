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
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";

test("unavailable diagnostics remain visible without entering source selections", async () => {
  await withTempWorkspace(async (cwd) => {
    await writeFile(path.join(cwd, "notes.unknown"), "alpha\nbeta\ngamma\n");
    const run = await new PiIntegrationTest({
      testName: "diagnostic-readiness-panels",
      artifactsDir: testArtifactsDir(import.meta.filename),
      rawMode: false,
      isolateUserResources: true,
      cwd,
      extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
      tools: ["read", "search", "codemode"],
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "scope",
              name: "codemode",
              arguments: {
                code: String.raw`
const result = await tools.read({path:"notes.unknown",views:["diagnostics","anchors","ghost"]});
// Readiness and ignored-view notices reach the model, not the script's text.
if(typeof result?.text !== "string" || !result.text.includes("beta") || /unavailable|lint:|lsp:|ghost/.test(result.text)) throw Error(JSON.stringify(result));
const outside = await tools.search({path:result,query:"regex:unavailable|lint:|lsp:|ghost"});
if(outside.matches.length !== 0 || outside.complete !== true) throw Error(JSON.stringify(outside));
store("diagnosticReadiness",result);
`,
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage(
          [
            toolCall({
              id: "panel",
              name: "codemode",
              arguments: {
                code: String.raw`
const beta = await tools.search({path:load("diagnosticReadiness"),query:"beta"});
const value = await tools.read({path:beta});
if(!value.text.includes("beta") || value.text.includes("alpha") || value.text.includes("gamma")) throw Error(value.text);
await tools.read({path:"notes.unknown",views:["diagnostics","anchors","ghost"]});
`,
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Inspect diagnostic readiness while preserving the file selection.");
    for (const id of ["scope", "panel"])
      expect(getToolExecution(run, id).isError, getToolResultText(run, id)).toBe(false);
    const rendered = run.tuiRenderedOutput.replace(/\s+/gu, " ");
    expect(rendered).toContain("lint: unavailable");
    expect(rendered).toContain("lsp: unavailable");
    expect(rendered).toContain("ghost");
    expect(rendered).toContain("alpha");
    expect(rendered).toContain("beta");
    expect(rendered).toContain("gamma");
    expect(await readFile(path.join(cwd, "notes.unknown"), "utf8")).toBe("alpha\nbeta\ngamma\n");
  });
});
