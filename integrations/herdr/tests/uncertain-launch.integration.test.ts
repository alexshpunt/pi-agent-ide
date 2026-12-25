import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test/base";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";

const root = path.dirname(import.meta.dirname);
const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };

test("uncertain launches expose their terminals instead of reporting success", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-uncertain-launch-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-uncertain-launch",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [ide.extension, path.join(root, "tests/fixtures/uncertain-launch-bridge.ts")],
      tools: ["subagent", "replicate", "restore"],
      timeoutMs: 90000,
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "sub",
              name: "subagent",
              arguments: { name: "worker", task: "Test", profile: "feature" },
              ...once,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage(
          [
            toolCall({
              id: "rep",
              name: "replicate",
              arguments: { name: "worker", task: "Test" },
              ...once,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage(
          [
            toolCall({
              id: "restore",
              name: "restore",
              arguments: { bookmark: "pk-12345678" },
              ...once,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done.", once)]),
      ],
    }).run("Exercise uncertain launches.");
    await ide.record(result.artifacts.directory);
    for (const [id, terminal] of [
      ["sub", "fixture/t1"],
      ["rep", "fixture/t2"],
      ["restore", "fixture/t3"],
    ]) {
      expect(getToolExecution(result, id).isError).toBe(true);
      expect(getToolResultText(result, id)).toContain(`herdr:${terminal}`);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);
