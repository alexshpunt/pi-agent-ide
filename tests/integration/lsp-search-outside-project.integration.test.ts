import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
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

test("real Pi searches the symbols of a project folder outside the session folder", async () => {
  const root = path.resolve(".agents/tmp/lsp-search-outside");
  await mkdir(root, { recursive: true });
  const parent = await mkdtemp(path.join(root, "run-"));
  const cwd = path.join(parent, "session");
  const outside = path.join(parent, "outside");
  // The repository mark keeps the folder from taking a project of the folders above it.
  const plain = path.join(parent, "plain");
  try {
    for (const file of ["src/alpha.ts", "other/beta.ts"]) {
      await mkdir(path.dirname(path.join(outside, file)), { recursive: true });
      await writeFile(path.join(outside, file), "export const needleKept = 1;\n");
    }
    await writeFile(path.join(outside, "tsconfig.json"), '{"include":["src","other"]}\n');
    await mkdir(path.join(plain, ".git"), { recursive: true });
    await writeFile(path.join(plain, "note.ts"), "export const needleKept = 1;\n");
    await mkdir(cwd);
    const search = (id: string, folder: string) => ({
      id,
      name: "lsp_search",
      arguments: { path: folder, query: "needleKept" },
    });
    const calls = [
      search("root", outside),
      search("subfolder", path.relative(cwd, path.join(outside, "src"))),
      search("plain", plain),
    ];
    const result = await new PiIntegrationTest({
      testName: "lsp-search-outside-project",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      // A process of its own, so relative paths start at this session folder.
      transport: "rpc",
      rawMode: false,
      extensions: [path.resolve("src/pi-agent-ide.ts")],
      tools: ["lsp_search"],
      conversation: [
        ...calls.map((call) => assistantMessage([toolCall(call)], { stopReason: "toolUse" })),
        assistantMessage([text("Done")]),
      ],
    }).run("Run each supplied search.");
    const output = (id: string) => getToolResultText(result, id);
    for (const id of ["root", "subfolder"])
      expect(getToolExecution(result, id).isError, output(id)).toBe(false);
    expect(output("root")).toContain("alpha.ts");
    expect(output("root")).toContain("beta.ts");
    expect(output("subfolder")).toContain("alpha.ts");
    expect(output("subfolder")).not.toContain("beta.ts");
    expect(getToolExecution(result, "plain").isError, output("plain")).toBe(true);
    expect(output("plain")).not.toContain("note.ts");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}, 120_000);
