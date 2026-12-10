// Exercise the real Pi write tool and Herdr provider with a controlled App bridge.
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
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
const fixture = path.join(root, "tests/fixtures/bridge.ts");
const calls = (id: string, name: string, args: Record<string, unknown>) =>
  assistantMessage(
    [
      toolCall({
        id,
        name,
        arguments: args,
        chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER },
      }),
    ],
    { stopReason: "toolUse" },
  );

test("write waits for delayed delivery and preserves definite send refusals", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-delayed-write-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-delayed-write",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      extensions: [ide.extension, fixture],
      tools: ["read", "write", "herdr_fixture"],
      timeoutMs: 120_000,
      conversation: [
        calls("read", "read", { path: "herdr:t7" }),
        calls("delay-mode", "herdr_fixture", { mode: "send-delayed" }),
        calls("send", "write", { path: "herdr:t7", content: "delayed-message-fixture" }),
        // If the tool timed out, wait for the still-running App command before observing effects.
        calls("await-delivery", "herdr_fixture", { mode: "await-delivery" }),
        calls("deadline-mode", "herdr_fixture", { mode: "send-deadline" }),
        calls("deadline", "write", { path: "herdr:t7", content: "refused-deadline-fixture" }),
        calls("size-mode", "herdr_fixture", { mode: "send-size" }),
        calls("size", "write", { path: "herdr:t7", content: "refused-size-fixture" }),
        calls("unknown-mode", "herdr_fixture", { mode: "send-unknown" }),
        calls("unknown", "write", { path: "herdr:t7", content: "unknown-message-fixture" }),
        assistantMessage([
          text("Done", { chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER } }),
        ]),
      ],
    }).run("Send messages to the fixture agent.");
    await ide.record(result.artifacts.directory);
    expect(JSON.parse(await readFile(path.join(cwd, "delivered.json"), "utf8"))).toBe(
      "delayed-message-fixture",
    );
    const requests = JSON.parse(await readFile(path.join(cwd, "bridge-requests.json"), "utf8")) as {
      name: string;
      args: Record<string, unknown>;
    }[];
    expect(
      requests.filter(({ name }) => name === "agent.send").map(({ args }) => args.message),
    ).toEqual([
      "delayed-message-fixture",
      "refused-deadline-fixture",
      "refused-size-fixture",
      "unknown-message-fixture",
    ]);
    expect(JSON.parse(await readFile(path.join(cwd, "unknown-delivered.json"), "utf8"))).toBe(
      "unknown-message-fixture",
    );
    const unknown = getToolExecution(result, "unknown");
    const unknownDetails = getToolExecutionDetails(unknown);
    expect(unknownDetails).toMatchObject({
      metadata: {
        semanticAction: { ok: false, effect: "unknown", error: { code: "HERDR_SEND_FAILED" } },
      },
    });
    const guidance = JSON.stringify(unknown);
    expect(guidance).toMatch(/inspect|check/i);
    expect(guidance).toMatch(/retr(y|ying)|send again/i);
    expect(getToolExecution(result, "send").isError).toBe(false);
    expect(getToolExecutionDetails(getToolExecution(result, "send"))).toMatchObject({
      metadata: { semanticAction: { kind: "herdr-message", effect: "applied" } },
    });
    for (const reason of ["deadline", "size"]) {
      expect(getToolExecutionDetails(getToolExecution(result, reason))).toMatchObject({
        metadata: {
          semanticAction: {
            kind: "herdr-message",
            ok: false,
            effect: "not-applied",
            error: { code: "HERDR_NOT_SUBMITTED", reason },
          },
        },
      });
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 150_000);
test("write reports unknown when delivery happens after its deadline", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-expired-write-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-expired-write",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      extensions: [ide.extension, fixture],
      tools: ["read", "write", "herdr_fixture"],
      timeoutMs: 180_000,
      conversation: [
        calls("read-expired", "read", { path: "herdr:t7" }),
        calls("expired-mode", "herdr_fixture", { mode: "send-beyond-deadline" }),
        calls("expired-send", "write", { path: "herdr:t7", content: "late-message-fixture" }),
        calls("await-expired", "herdr_fixture", { mode: "await-delivery" }),
        assistantMessage([
          text("Done", { chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER } }),
        ]),
      ],
    }).run("Send a message to the fixture agent.");
    await ide.record(result.artifacts.directory);
    expect(JSON.parse(await readFile(path.join(cwd, "delivered.json"), "utf8"))).toBe(
      "late-message-fixture",
    );
    const requests = JSON.parse(await readFile(path.join(cwd, "bridge-requests.json"), "utf8")) as {
      name: string;
    }[];
    expect(requests.filter(({ name }) => name === "agent.send")).toHaveLength(1);
    const sent = getToolExecution(result, "expired-send");
    expect(sent.isError).toBe(true);
    expect(getToolExecutionDetails(sent)).toMatchObject({
      code: "TOOL_TIMEOUT",
      effect: "unknown",
    });
    const guidance = JSON.stringify(sent);
    expect(guidance).toMatch(/inspect|check/i);
    expect(guidance).toMatch(/retr(y|ying)|send again/i);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 210_000);
