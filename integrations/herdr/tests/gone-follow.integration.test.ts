import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolExecutionDetails,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test/base";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";

const root = path.dirname(import.meta.dirname);
const chunks = { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER };

test("a helper removed outside its owner no longer blocks pending work", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-gone-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-gone-follow",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [ide.extension, path.join(root, "tests/fixtures/gone-bridge.ts")],
      tools: ["subagent", "herdr_vanish_fixture"],
      timeoutMs: 90000,
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "sub",
              name: "subagent",
              arguments: { name: "worker", task: "Do the work.", profile: "research" },
              chunks,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage(
          [toolCall({ id: "gone", name: "herdr_vanish_fixture", arguments: {}, chunks })],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done.", { chunks })]),
      ],
    }).run("Start the worker and check pending work after it disappears.");
    await ide.record(result.artifacts.directory);
    expect(getToolExecution(result, "sub").isError).toBe(false);
    expect(getToolExecution(result, "gone").isError).toBe(false);
    expect(getToolExecutionDetails(getToolExecution(result, "gone"))).toEqual({ pending: [] });
    const snapshot = result.traceEvents.findLast((event) => event.type === "session_snapshot");
    const branch = snapshot?.branch as {
      type: string;
      customType?: string;
      data?: { terminal?: string };
    }[];
    expect(
      branch.some(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "herdr-replica-closed" &&
          entry.data?.terminal === "local/t7",
      ),
    ).toBe(true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);
