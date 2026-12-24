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

// The shared editor prints only the code of a failed resource write; the reason must still arrive.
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
      tools: ["write", "codemode"],
      conversation: [
        call("facet", "write", { path: `${source}#state`, content: "Facet-state" }),
        call("fields", "write", { path: `${source}#fields`, content: '{"state":"Card-state"}' }),
        call("script", "codemode", {
          code: `try { await tools.write({path:"${source}#state",content:"Script-state"}); } catch(error) { text(String(error)); }`,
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
      console.log(`--- ${id}\n${shown}`);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);
