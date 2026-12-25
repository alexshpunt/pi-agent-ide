import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";

test("path-only file policy allows and denies directory copies before writing", async () => {
  await withTempWorkspace(async (cwd) => {
    await mkdir(path.join(cwd, "source"));
    await writeFile(path.join(cwd, "source", "note.txt"), "contents");
    await mkdir(path.join(cwd, "denied-source"));
    await writeFile(path.join(cwd, "denied-source", "blocked.txt"), "protected");
    const run = await new PiIntegrationTest({
      testName: "path-only-directory-guard",
      cwd,
      isolateUserResources: true,
      artifactsDir: testArtifactsDir(import.meta.filename),
      extensions: [
        path.resolve("src/pi-agent-ide.ts"),
        path.resolve("tests/integration/support/path-guard-extension.ts"),
      ],
      tools: ["copy"],
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "allowed",
              name: "copy",
              arguments: { path: "source", target: "allowed" },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage(
          [
            toolCall({
              id: "blocked",
              name: "copy",
              arguments: { path: "denied-source", target: "blocked" },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Copy both directories");
    expect(getToolExecution(run, "allowed").isError).toBe(false);
    expect(await readFile(path.join(cwd, "allowed", "note.txt"), "utf8")).toBe("contents");
    expect(getToolExecution(run, "blocked").isError).toBe(true);
    await expect(readFile(path.join(cwd, "blocked", "blocked.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(path.join(cwd, "denied-source", "blocked.txt"), "utf8")).toBe(
      "protected",
    );
  });
});
