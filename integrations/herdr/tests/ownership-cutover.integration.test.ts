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

function gainsIn(branch: unknown) {
  return ((branch ?? []) as { type: string; details?: { ownershipEventId?: string } }[]).filter(
    (entry) =>
      entry.type === "custom_message" && entry.details?.ownershipEventId === "gain-receipt",
  );
}

test("wakes an idle owner while a background question panel remains open", async () => {
  const ide = await currentIde();
  const tmp = path.join(path.dirname(import.meta.dirname), ".tmp");
  await mkdir(tmp, { recursive: true });
  const cwd = await mkdtemp(path.join(tmp, "herdr-owner-panel-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-ownership-idle-panel",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      extensions: [
        ide.extension,
        path.join(import.meta.dirname, "fixtures/ownership-cutover-bridge.ts"),
      ],
      tools: ["ownership_fixture"],
      timeoutMs: 30_000,
      conversation: [
        call("open-panel"),
        assistantMessage([text("First run finished.", once)]),
        call("panel-probe"),
        assistantMessage([text("Wake received.", once)]),
      ],
    }).run("Exercise an idle ownership wake with an open background panel.");
    await ide.record(result.artifacts.directory);
    expect(getToolExecutionDetails(getToolExecution(result, "open-panel"))).toMatchObject({
      panelOpen: true,
    });
    const probe = getToolExecutionDetails(getToolExecution(result, "panel-probe")) as {
      dispatch: { first: { state: string }; repeat: { state: string } };
    };
    expect(probe).toMatchObject({
      panelOpen: true,
      dispatch: { idle: true, panelOpen: true },
      replay: { state: "persisted" },
    });
    expect(["queued", "persisted"]).toContain(probe.dispatch.first.state);
    expect(["queued", "persisted"]).toContain(probe.dispatch.repeat.state);
    const snapshot = result.traceEvents.findLast((event) => event.type === "session_snapshot");
    const reports = (
      (snapshot?.branch ?? []) as { type: string; details?: { ownershipEventId?: string } }[]
    ).filter(
      (entry) =>
        entry.type === "custom_message" && entry.details?.ownershipEventId === "idle-panel-report",
    );
    expect(reports).toHaveLength(1);
    expect(result.traceEvents.filter((event) => event.type === "agent_start")).toHaveLength(2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);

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
        call("independent"),
        assistantMessage([text("Noted.", once)]),
      ],
    }).run("Exercise the ownership receiver.");
    await ide.record(result.artifacts.directory);
    const delivered = getToolExecutionDetails(getToolExecution(result, "deliver")) as {
      report: { report: { content: string } };
    };
    expect(delivered).toMatchObject({
      wrongSession: { state: "refused" },
      blocked: { state: "queued" },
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
    expect(getToolExecutionDetails(getToolExecution(result, "independent"))).toMatchObject({
      loss: { state: "queued" },
      repeated: { state: "queued" },
      moved: { state: "queued" },
      gain: { state: "refused" },
    });
    const snapshot = result.traceEvents.findLast((event) => event.type === "session_snapshot");
    const branch = (snapshot?.branch ?? []) as {
      type: string;
      customType?: string;
      display?: boolean;
      content?: string;
      data?: { kind?: string; newOwner?: unknown; revision?: number };
      details?: {
        kind?: string;
        ownershipEventId?: string;
        newOwner?: unknown;
        target?: { task?: string };
      };
    }[];
    const messages = branch.filter(
      (entry) => entry.type === "custom_message" && entry.details?.ownershipEventId,
    );
    expect(messages.every((entry) => entry.display === false)).toBe(true);
    expect(messages.map((entry) => entry.details?.kind).sort()).toEqual([
      "gain",
      "loss",
      "moved",
      "moved",
      "subagent",
    ]);
    const independent = messages.filter((entry) => entry.details?.newOwner === null);
    expect(independent.map((entry) => entry.details?.ownershipEventId)).toEqual([
      "independent-loss",
      "independent-moved",
    ]);
    expect(independent.every((entry) => entry.details?.target?.task === undefined)).toBe(true);
    expect(
      branch.some(
        (entry) =>
          entry.customType === "herdr-ownership-transfer" &&
          entry.data?.kind === "loss" &&
          entry.data.newOwner === null &&
          entry.data.revision === 13,
      ),
    ).toBe(true);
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
    expect(gainsIn(snapshot?.branch)).toHaveLength(1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);

test("recovers a dropped gain after TUI dequeue without aborting the current run", async () => {
  const ide = await currentIde();
  const tmp = path.join(path.dirname(import.meta.dirname), ".tmp");
  await mkdir(tmp, { recursive: true });
  const cwd = await mkdtemp(path.join(tmp, "herdr-owner-dequeue-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-ownership-after-dequeue",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      extensions: [
        ide.extension,
        path.join(import.meta.dirname, "fixtures/ownership-cutover-bridge.ts"),
      ],
      tools: ["ownership_fixture"],
      timeoutMs: 30_000,
      conversation: [
        call("dequeue"),
        assistantMessage([text("First run finished.", once)]),
        call("retry"),
        call("recheck"),
        assistantMessage([text("Probe finished.", once)]),
      ],
    }).run("Exercise dequeue and redelivery.");
    await ide.record(result.artifacts.directory);
    expect(getToolExecutionDetails(getToolExecution(result, "dequeue"))).toMatchObject({
      first: { state: "queued" },
      repeat: { state: "queued" },
      editor: "Queued editor draft.",
      hasPendingMessages: false,
    });
    const firstSettle = result.traceEvents.find((event) => event.type === "agent_settled");
    expect(firstSettle).toMatchObject({ event: { aborted: false } });
    const snapshots = result.traceEvents.filter((event) => event.type === "session_snapshot");
    expect(gainsIn(snapshots.at(0)?.branch)).toHaveLength(0);
    expect(getToolExecutionDetails(getToolExecution(result, "retry"))).toMatchObject({
      first: { state: "queued" },
      repeat: { state: "queued" },
    });
    expect(getToolExecutionDetails(getToolExecution(result, "recheck"))).toMatchObject({
      gain: { state: "persisted" },
    });
    expect(gainsIn(snapshots.at(-1)?.branch)).toHaveLength(1);
    expect(result.traceEvents.filter((event) => event.type === "agent_start")).toHaveLength(2);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);
