import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";

import { linearPackageRoot as root } from "#linear-tests/fixtures/package-root.ts";

const source = "linear://example/issue/ENG-1";
const call = (id: string, name: string, args: Record<string, unknown>) =>
  assistantMessage([toolCall({ id, name, arguments: args })], { stopReason: "toolUse" });

const create = (label: string) => ({
  path: "linear://example/issue/new",
  content: JSON.stringify({ title: "Example", team: "EX", labels: [label] }),
});

// The reason travels with its own failure.
test("a refused write tells the agent why, directly and in codemode", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp/refused-write-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "linear-refused-write",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      timeoutMs: 90000,
      extensions: [
        ide.extension,
        "builtin:codemode",
        path.join(root, "tests/fixtures/refused-write.ts"),
      ],
      tools: ["write", "replace", "codemode"],
      conversation: [
        call("facet", "write", { path: `${source}#state`, content: "Facet-state" }),
        call("fields", "write", { path: `${source}#fields`, content: '{"state":"Card-state"}' }),
        call("script", "codemode", {
          code: `try { await tools.write({path:"${source}#state",content:"Script-state"}); } catch(error) { text(String(error)); }`,
        }),
        assistantMessage(
          [
            toolCall({ id: "first", name: "write", arguments: create("Alpha") }),
            toolCall({ id: "second", name: "write", arguments: create("Beta") }),
          ],
          { stopReason: "toolUse" },
        ),
        call("both", "codemode", {
          code: `const made = await Promise.allSettled([tools.write(${JSON.stringify(create("Gamma"))}), tools.write(${JSON.stringify(create("Delta"))})]);
for (const one of made) text("<<" + String(one.reason) + ">>");`,
        }),
        call("swallowed", "codemode", {
          code: `try { await tools.write({path:"${source}#state",content:"Swallowed-state"}); } catch {}
try { await tools.write({path:"${source}#state",content:"No-reason"}); } catch(error) { text(String(error)); }`,
        }),
        // One editor batch that saves two resources.
        call("batch", "codemode", {
          code: `await tools.replace({path:"${source}#state", at:"Todo", text:"Left-state"});
await tools.replace({path:"linear://example/issue/ENG-2#state", at:"Todo", text:"Right-state"});`,
        }),
        assistantMessage([text("Saw why each write was refused.")]),
      ],
    }).run("Set the synthetic issue state. Do not contact real Linear.");
    await ide.record(result.artifacts.directory);
    for (const [id, state] of [
      ["facet", "Facet-state"],
      ["fields", "Card-state"],
      ["script", "Script-state"],
    ] as const) {
      const shown = getToolResultText(result, id);
      expect(shown).toContain("LINEAR_OPERATION_VALIDATION_FAILED");
      expect(shown).toContain(`Could not find state "${state}"`);
    }
    // Each failure shows its own reason, also when the same address fails twice at once.
    for (const [id, own, other] of [
      ["first", "Alpha", "Beta"],
      ["second", "Beta", "Alpha"],
    ] as const) {
      const shown = getToolResultText(result, id);
      expect(shown).toContain(`Could not find label "${own}"`);
      expect(shown).not.toContain(`"${other}"`);
    }
    // Codemode reports each failed nested write under its own heading.
    const failures = (id: string) => {
      const shown = getToolResultText(result, id);
      return shown.split("\n- write ").slice(1);
    };
    const [gamma, delta] = failures("both");
    expect(gamma).toContain(`Could not find label "Gamma"`);
    expect(gamma).not.toContain("Delta");
    expect(delta).toContain(`Could not find label "Delta"`);
    expect(delta).not.toContain("Gamma");
    const [explained, unexplained] = failures("swallowed");
    expect(explained).toContain(`Could not find state "Swallowed-state"`);
    expect(unexplained).toContain("LINEAR_OPERATION_VALIDATION_FAILED");
    expect(unexplained).not.toContain("Could not find");
    expect(getToolResultText(result, "batch")).toContain(`Could not find state "Left-state"`);
    expect(getToolResultText(result, "batch")).toContain(`Could not find state "Right-state"`);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);
