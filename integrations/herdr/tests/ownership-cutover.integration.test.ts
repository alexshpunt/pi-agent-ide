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

const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };
const call = (phase: string, id = phase) =>
  assistantMessage([toolCall({ id, name: "ownership_fixture", arguments: { phase }, ...once })], {
    stopReason: "toolUse",
  });

// A real Pi must not acknowledge an enqueued message as saved or dispatch a replay twice.
test("deduplicates admitted messages while queued and after persistence", async () => {
  const ide = await currentIde();
  const tmp = path.join(path.dirname(import.meta.dirname), ".tmp");
  await mkdir(tmp, { recursive: true });
  const cwd = await mkdtemp(path.join(tmp, "herdr-owner-cutover-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-ownership-cutover",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      extensions: [
        ide.extension,
        path.join(import.meta.dirname, "fixtures/ownership-cutover-bridge.ts"),
      ],
      tools: ["ownership_fixture"],
      timeoutMs: 60_000,
      conversation: [
        call("deliver"),
        call("recheck"),
        call("recheck", "confirm"),
        assistantMessage([text("Noted.", once)]),
      ],
    }).run("Exercise the ownership receiver.");
    await ide.record(result.artifacts.directory);
    const delivered = getToolExecutionDetails(getToolExecution(result, "deliver")) as {
      report: { report: { content: string } };
    };
    expect(delivered).toMatchObject({
      wrongSession: { state: "refused" },
      blocked: { state: "deferred" },
      queued: { state: "queued" },
      repeat: { state: "queued" },
      quiet: { state: "queued" },
      callsUnderFence: 0,
      report: {
        revision: 12,
        report: { wake: true },
      },
    });
    expect(delivered.report.report.content).toContain("shard-17-result");
    expect(getToolExecutionDetails(getToolExecution(result, "recheck"))).toMatchObject({
      gain: { state: "persisted" },
      report: { state: "queued" },
    });
    const confirmed = getToolExecutionDetails(getToolExecution(result, "confirm")) as {
      baseline: { signature: string };
    };
    expect(confirmed).toMatchObject({
      gain: { state: "persisted" },
      report: { state: "persisted" },
      baseline: { state: "observed" },
    });
    expect(confirmed.baseline.signature).toMatch(/^[a-f0-9]{64}$/u);
    const snapshot = result.traceEvents.findLast((event) => event.type === "session_snapshot");
    const branch = (snapshot?.branch ?? []) as {
      type: string;
      customType?: string;
      content?: string;
      details?: { kind?: string; ownershipEventId?: string; target?: { task?: string } };
    }[];
    const messages = branch.filter(
      (entry) => entry.type === "custom_message" && entry.details?.ownershipEventId,
    );
    expect(messages.map((entry) => entry.details?.kind).sort()).toEqual([
      "gain",
      "moved",
      "subagent",
    ]);
    const gain = messages.findIndex((entry) => entry.details?.kind === "gain");
    const stop = messages.findIndex((entry) => entry.customType === "herdr-replica");
    const moved = messages.find((entry) => entry.details?.kind === "moved");
    expect(gain).toBeLessThan(stop);
    expect(messages[gain].content).toContain("Reconcile shard-17");
    expect(moved?.details?.target?.task).toBeUndefined();
    expect(moved?.content).not.toContain("Reconcile shard-17");
    expect(result.traceEvents.filter((event) => event.type === "agent_start")).toHaveLength(1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 90_000);

test("recovers a dropped gain after TUI cancellation without duplicating the wake", async () => {
  const ide = await currentIde();
  const tmp = path.join(path.dirname(import.meta.dirname), ".tmp");
  await mkdir(tmp, { recursive: true });
  const cwd = await mkdtemp(path.join(tmp, "herdr-owner-cancel-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-ownership-after-cancel",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      extensions: [
        ide.extension,
        path.join(import.meta.dirname, "fixtures/ownership-cutover-bridge.ts"),
      ],
      tools: ["ownership_fixture"],
      timeoutMs: 30_000,
      conversation: [call("cancel"), call("recheck"), assistantMessage([text("Noted.", once)])],
    }).run("Exercise cancellation and redelivery.");
    await ide.record(result.artifacts.directory);
    expect(getToolExecutionDetails(getToolExecution(result, "recheck"))).toMatchObject({
      cancel: {
        first: { state: "queued" },
        repeat: { state: "queued" },
        retried: { state: "queued" },
        replayed: { state: "queued" },
      },
      gain: { state: "persisted" },
    });
    const settled = result.traceEvents.find((event) => event.type === "agent_settled");
    expect(settled).toMatchObject({ event: { aborted: true } });
    expect(result.traceEvents.filter((event) => event.type === "agent_start")).toHaveLength(2);
    const snapshot = result.traceEvents.findLast((event) => event.type === "session_snapshot");
    const branch = (snapshot?.branch ?? []) as {
      type: string;
      details?: { ownershipEventId?: string };
    }[];
    expect(
      branch.filter(
        (entry) =>
          entry.type === "custom_message" && entry.details?.ownershipEventId === "gain-receipt",
      ),
    ).toHaveLength(1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);
