import { mkdir, writeFile } from "node:fs/promises";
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

/** An MP4 file type box followed by bytes that are not text. */
const video = Buffer.concat([
  Buffer.from("\0\0\0\u0018ftypmp42\0\0\0\0mp42isom", "latin1"),
  Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 7) % 256)),
]);

test("the IDE alone reads a video file as it reads any other binary file", async () => {
  await withTempWorkspace(async (cwd) => {
    await mkdir(path.join(cwd, "video"));
    await mkdir(path.join(cwd, "other"));
    await writeFile(path.join(cwd, "video/clip.mp4"), video);
    await writeFile(path.join(cwd, "other/clip.bin"), video);

    const result = await new PiIntegrationTest({
      testName: "read-video-file",
      artifactsDir: testArtifactsDir(import.meta.filename),
      rawMode: false,
      cwd,
      extensions: [path.resolve("src/pi-agent-ide.ts")],
      tools: ["read"],
      conversation: [
        assistantMessage(
          [
            toolCall({ id: "video", name: "read", arguments: { path: "video/clip.mp4" } }),
            toolCall({ id: "other", name: "read", arguments: { path: "other/clip.bin" } }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Read both files");

    const outcome = (id: string, file: string) => ({
      isError: getToolExecution(result, id).isError,
      // Each result holds its own file name and, for text reads, its own result id.
      text: getToolResultText(result, id)
        .replaceAll(file, "<file>")
        .replaceAll(/RESULT#\w+/gu, "RESULT#"),
    });
    expect(outcome("video", "video/clip.mp4")).toEqual(outcome("other", "other/clip.bin"));
  });
});
