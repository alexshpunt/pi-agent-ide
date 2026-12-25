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
const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };
const call = (id: string, args: Record<string, unknown>) =>
  assistantMessage(
    [toolCall({ id, name: "herdr_user_action_fixture", arguments: args, ...once })],
    {
      stopReason: "toolUse",
    },
  );

// Contract: in a real helper Pi, each herdr:user-action reaches the helper's recorded owner as one message tagged
// with the helper, in the order the actions happened; without an owner nothing is sent and nothing throws.
test("a helper tells its owner what the user did in its mini GUI, in order, and drops it without an owner", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-user-action-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-user-action",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [ide.extension, path.join(root, "tests/fixtures/user-action-bridge.ts")],
      tools: ["herdr_user_action_fixture"],
      timeoutMs: 90000,
      conversation: [
        call("owned", {
          expect: 3,
          actions: [
            { action: "send", text: "try the other way" },
            { action: "kill", address: "shell:watch" },
            { action: "stop", turn: 4 },
          ],
        }),
        call("orphan", { owner: false, expect: 0, actions: [{ action: "stop" }] }),
        assistantMessage([text("Done.", once)]),
      ],
    }).run('<hc from="workstation/t1">Report what the user did.</hc>');
    await ide.record(result.artifacts.directory);

    expect(getToolExecution(result, "owned").isError).toBe(false);
    const { sent } = getToolExecutionDetails(getToolExecution(result, "owned")) as {
      sent: { terminal: string; message: string }[];
    };
    expect(sent.map((item) => item.terminal)).toEqual([
      "workstation/t1",
      "workstation/t1",
      "workstation/t1",
    ]);
    for (const { message } of sent) expect(message).toMatch(/^<hc from="workstation\/t2 exec-x">/u);
    expect(sent[0].message).toContain("try the other way");
    expect(sent[1].message).toContain("shell:watch");
    expect(sent[2].message).toContain("stopped");

    expect(getToolExecutionDetails(getToolExecution(result, "orphan"))).toEqual({ sent: [] });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);

// Contract: an untagged message in the helper's own chat starts an attended stretch, so its mini GUI
// actions stay with the user instead of being forwarded to the owner.
test("an attended helper drops what the user did in its mini GUI", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-user-action-attended-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-user-action-attended",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [ide.extension, path.join(root, "tests/fixtures/user-action-bridge.ts")],
      tools: ["herdr_user_action_fixture"],
      timeoutMs: 90000,
      conversation: [
        call("attended", {
          expect: 0,
          actions: [
            { action: "send", text: "try the other way" },
            { action: "stop", turn: 2 },
          ],
        }),
        assistantMessage([text("Done.", once)]),
      ],
    }).run("Report what the user did.");
    await ide.record(result.artifacts.directory);

    expect(getToolExecution(result, "attended").isError).toBe(false);
    expect(getToolExecutionDetails(getToolExecution(result, "attended"))).toEqual({ sent: [] });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);
