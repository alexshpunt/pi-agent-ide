import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolExecutionDetails,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { expect, test } from "vitest";

test("real Pi discovers file globs below an ignored parent", async () => {
  const root = path.resolve(".agents/tmp/file-search-runtime");
  await mkdir(root, { recursive: true });
  const parent = await mkdtemp(path.join(root, "run-"));
  const cwd = path.join(parent, "results/workspace");
  try {
    await mkdir(path.join(parent, ".git"));
    await writeFile(path.join(parent, ".gitignore"), "results/\n");
    await mkdir(path.join(cwd, "cases"), { recursive: true });
    await writeFile(
      path.join(cwd, "cases/part-001.test.ts"),
      "legacy\u200bCheckout\n".repeat(1000),
    );
    const patterns = ["cases/*.test.ts", "**/cases/*.test.ts", "*.test.ts"];
    const result = await new PiIntegrationTest({
      testName: "file-search-globs",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      extensions: [path.resolve("src/pi-agent-ide.ts")],
      tools: ["file_search"],
      conversation: [
        ...patterns.map((pattern, index) =>
          assistantMessage(
            [
              toolCall({
                id: `search-${index}`,
                name: "file_search",
                arguments: { pattern, path: "." },
              }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Find the matching files using each supplied query.");
    for (let index = 0; index < patterns.length; index += 1) {
      const call = getToolExecution(result, `search-${index}`);
      expect(call.isError).toBe(false);
      expect(getToolExecutionDetails(call)).toMatchObject({
        resolverId: "files",
        payload: { files: ["cases/part-001.test.ts"], complete: true },
      });
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}, 120_000);
test("real Pi matches globs with / below the searched folder, not the session folder", async () => {
  const root = path.resolve(".agents/tmp/file-search-runtime");
  await mkdir(root, { recursive: true });
  const parent = await mkdtemp(path.join(root, "roots-"));
  const cwd = path.join(parent, "session");
  const outside = path.join(parent, "outside");
  try {
    // A language server needs a project, and lsp_search looks for one only inside the session
    // folder of a directory scope, so its scope is a subfolder.
    for (const tree of [outside, path.join(cwd, "tree")]) {
      for (const file of ["src/alpha.ts", "other/beta.ts"]) {
        await mkdir(path.dirname(path.join(tree, file)), { recursive: true });
        await writeFile(path.join(tree, file), "export const needleKept = 1;\n");
      }
    }
    await mkdir(path.join(parent, ".git"));
    await writeFile(path.join(cwd, "tsconfig.json"), '{"include":["tree/**/*.ts"]}\n');
    const scope = path.relative(cwd, outside);
    const calls = [
      { id: "files", name: "file_search", arguments: { path: scope, pattern: "src/*.ts" } },
      {
        id: "ast",
        name: "ast_search",
        arguments: { path: scope, pattern: "const $NAME = $VALUE", include: "src/*.ts" },
      },
      {
        id: "lsp",
        name: "lsp_search",
        arguments: { path: "tree", query: "needleKept", include: "src/*.ts" },
      },
    ];
    const result = await new PiIntegrationTest({
      testName: "search-globs-outside-cwd",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      extensions: [path.resolve("src/pi-agent-ide.ts")],
      tools: calls.map((call) => call.name),
      conversation: [
        ...calls.map((call) => assistantMessage([toolCall(call)], { stopReason: "toolUse" })),
        assistantMessage([text("Done")]),
      ],
    }).run("Run each supplied search.");
    for (const { id } of calls) {
      expect(getToolExecution(result, id).isError).toBe(false);
      expect(getToolResultText(result, id)).toContain("alpha.ts");
      expect(getToolResultText(result, id)).not.toContain("beta.ts");
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}, 120_000);
