import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolExecutionDetails,
  PiIntegrationTest,
  PiRun,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test/base";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";

const root = path.dirname(import.meta.dirname);
const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };
const call = (id: string, name: string, args: Record<string, unknown> = {}) =>
  assistantMessage([toolCall({ id, name, arguments: args, ...once })], { stopReason: "toolUse" });

type Entry = {
  type: string;
  id?: string;
  parentId?: string | null;
  cwd?: string;
  customType?: string;
  details?: { terminal?: string };
  data?: { owner?: string; covers?: string[]; state?: { ownership?: { receipts?: string[] } } };
};

/** Remove entries from a session copy while preserving its tree links. */
function withoutEntries(entries: Entry[], removed: Set<string>): Entry[] {
  const parents = new Map(
    entries.flatMap((entry) => (entry.id ? [[entry.id, entry.parentId] as const] : [])),
  );
  return entries
    .filter((entry) => !entry.id || !removed.has(entry.id))
    .map((entry) => {
      let parentId = entry.parentId;
      while (parentId && removed.has(parentId)) parentId = parents.get(parentId);
      return entry.parentId === undefined ? entry : { ...entry, parentId: parentId ?? null };
    });
}

test("checkpoint reload preserves followed helper and suppresses its already reported stop", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-checkpoint-"));
  const extensions = [
    ide.extension,
    path.join(root, "tests/fixtures/checkpoint-integration-bridge.ts"),
  ];
  try {
    const seed = await new PiIntegrationTest({
      testName: "herdr-checkpoint-seed",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      extensions,
      tools: ["replicate", "checkpoint_fixture"],
      timeoutMs: 90_000,
      conversation: [
        call("launch", "replicate", { name: "ordinary", task: "Inspect the fixture." }),
        call("seed", "checkpoint_fixture", { phase: "seed" }),
        call("checkpoint", "checkpoint_fixture", { phase: "checkpoint" }),
        assistantMessage([text("Saved.", once)]),
      ],
    }).run("Exercise ownership and save a checkpoint.");
    expect(getToolExecution(seed, "seed").isError).toBe(false);
    expect(getToolExecutionDetails(getToolExecution(seed, "seed"))).toMatchObject({
      ordinaryReported: true,
      transferredReported: true,
    });
    expect(getToolExecution(seed, "checkpoint").isError).toBe(false);
    const saved = await PiRun.open(seed.artifacts.run);
    if (!saved.session) throw new Error("Missing real Pi session");
    const entries = saved.session
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Entry);
    const checkpoint = entries.findLast(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === "pi-compact:checkpoint" &&
        entry.data?.owner === "herdr",
    );
    expect(checkpoint?.id).toBeDefined();
    expect(checkpoint?.data?.covers?.length).toBeGreaterThan(0);
    if (!checkpoint?.id || !checkpoint.data?.covers) throw new Error("Missing Herdr checkpoint");
    const covered = new Set(checkpoint.data.covers);
    const removedTypes = entries
      .filter((entry) => entry.id && covered.has(entry.id))
      .map((entry) => entry.customType);
    expect(removedTypes).toContain("herdr-ownership");
    expect(removedTypes).toContain("herdr-replica");
    const ordinaryStop = entries.find(
      (entry) => entry.customType === "herdr-replica" && entry.details?.terminal === "t10",
    );
    const transferredStop = entries.find(
      (entry) => entry.customType === "herdr-replica" && entry.details?.terminal === "t9",
    );
    expect(ordinaryStop?.id && covered.has(ordinaryStop.id)).toBe(true);
    expect(transferredStop?.id && covered.has(transferredStop.id)).toBe(true);
    const fullPath = path.join(cwd, "full.jsonl");
    const checkpointPath = path.join(cwd, "checkpoint.jsonl");
    const save = (file: string, rows: Entry[]) =>
      writeFile(
        file,
        `${rows.map((entry) => JSON.stringify(entry.type === "session" ? { ...entry, cwd } : entry)).join("\n")}\n`,
      );
    await save(fullPath, withoutEntries(entries, new Set([checkpoint.id])));
    await save(checkpointPath, withoutEntries(entries, new Set(checkpoint.data.covers)));

    const probe = async (label: string, session: string) => {
      const run = await new PiIntegrationTest({
        testName: `herdr-checkpoint-${label}`,
        artifactsDir: testArtifactsDir(import.meta.filename),
        cwd,
        isolateUserResources: true,
        // Force standalone processes: both copies must go through a fresh Pi session switch.
        tuiSize: { cols: 120, rows: 40 },
        extensions,
        tools: ["checkpoint_fixture"],
        timeoutMs: 90_000,
        environment: {
          HERDR_CHECKPOINT_SESSION: session,
          HERDR_CHECKPOINT_TRANSFERRED_REPORT: JSON.stringify(
            (
              getToolExecutionDetails(getToolExecution(seed, "seed")) as {
                transferredReport: unknown;
              }
            ).transferredReport,
          ),
          HERDR_CHECKPOINT_REPORT: JSON.stringify(
            (getToolExecutionDetails(getToolExecution(seed, "seed")) as { ordinaryReport: unknown })
              .ordinaryReport,
          ),
        },
        conversation: [
          call("probe", "checkpoint_fixture", { phase: "probe" }),
          assistantMessage([text("Done.", once)]),
        ],
      }).run("/checkpoint-resume");
      expect(getToolExecution(run, "probe").isError).toBe(false);
      return getToolExecutionDetails(getToolExecution(run, "probe"));
    };
    const replay = await probe("full-replay", fullPath);
    const restored = await probe("restored", checkpointPath);
    expect(replay).toMatchObject({
      duplicate: { state: "persisted" },
      duplicateStop: { state: "persisted" },
      duplicateTransferredStop: { state: "persisted" },
      baseline: { state: "observed" },
      repeatedReports: 0,
      newReports: 1,
    });
    const result = replay as { baseline: { signature?: unknown }; newReport?: string };
    expect(typeof result.baseline.signature).toBe("string");
    expect(result.newReport).toContain("shard-17-next-result");
    expect(restored).toEqual(replay);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 240_000);

test("three archived compactions retain delivered IDs without retaining large report bodies", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-checkpoint-growth-"));
  const extensions = [ide.extension, path.join(root, "tests/fixtures/checkpoint-growth-bridge.ts")];
  const sessionPath = path.join(cwd, "compacted.jsonl");
  const sizes: number[] = [];
  try {
    for (let round = 0; round < 4; round++) {
      const audit = call("audit", "checkpoint_growth_fixture", { phase: "audit" });
      const conversation =
        round === 3
          ? [audit, assistantMessage([text("Done.", once)])]
          : [
              ...(round > 0 ? [audit] : []),
              call("deliver", "checkpoint_growth_fixture", { phase: "deliver" }),
              call("checkpoint", "checkpoint_growth_fixture", { phase: "checkpoint" }),
              assistantMessage([text("Saved.", once)]),
            ];
      const run = await new PiIntegrationTest({
        testName: `herdr-checkpoint-growth-${round}`,
        artifactsDir: testArtifactsDir(import.meta.filename),
        cwd,
        isolateUserResources: true,
        ...(round > 0 ? { tuiSize: { cols: 120, rows: 40 } } : {}),
        extensions,
        tools: ["checkpoint_growth_fixture"],
        timeoutMs: 90_000,
        environment: { HERDR_GROWTH_ROUND: String(round), HERDR_GROWTH_SESSION: sessionPath },
        conversation,
      }).run(round === 0 ? "Deliver reports and checkpoint." : "/growth-resume");
      if (round > 0) {
        expect(getToolExecution(run, "audit").isError).toBe(false);
        expect(getToolExecutionDetails(getToolExecution(run, "audit"))).toEqual(
          Array(round * 40).fill("persisted"),
        );
      }
      if (round === 3) break;
      expect(getToolExecution(run, "deliver").isError).toBe(false);
      expect(getToolExecution(run, "checkpoint").isError).toBe(false);
      const session =
        round === 0
          ? (await PiRun.open(run.artifacts.run)).session
          : await readFile(sessionPath, "utf8");
      if (!session) throw new Error("Missing real Pi session");
      const entries = session
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Entry);
      const checkpoint = entries.findLast(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "pi-compact:checkpoint" &&
          entry.data?.owner === "herdr",
      );
      if (!checkpoint?.id || !checkpoint.data?.covers) throw new Error("Missing Herdr checkpoint");
      const removed = new Set(checkpoint.data.covers);
      const reports = entries.filter((entry) => entry.customType === "herdr-replica");
      expect(reports).toHaveLength(40);
      expect(reports.every((entry) => entry.id && removed.has(entry.id))).toBe(true);
      // pi-compact archives superseded checkpoints as well as covered records.
      for (const entry of entries) {
        if (
          entry.id &&
          entry.id !== checkpoint.id &&
          entry.customType === "pi-compact:checkpoint" &&
          entry.data?.owner === "herdr"
        )
          removed.add(entry.id);
      }
      const live = withoutEntries(entries, removed);
      const liveCheckpoints = live.filter(
        (entry) => entry.customType === "pi-compact:checkpoint" && entry.data?.owner === "herdr",
      );
      expect(liveCheckpoints).toHaveLength(1);
      const receipts = liveCheckpoints[0]?.data?.state?.ownership?.receipts;
      const sessionId = entries.find((entry) => entry.type === "session")?.id;
      expect(typeof sessionId).toBe("string");
      const expectedReceipts = Array.from({ length: (round + 1) * 40 }, (_, index) =>
        JSON.stringify([`delivery-${index}`, sessionId]),
      );
      expect(receipts).toHaveLength(expectedReceipts.length);
      expect(receipts?.slice().sort()).toEqual(expectedReceipts.slice().sort());
      expect(Buffer.byteLength(JSON.stringify(receipts))).toBe(
        Buffer.byteLength(JSON.stringify(expectedReceipts)),
      );
      const liveHerdr = live.filter(
        (entry) =>
          entry.customType?.startsWith("herdr-") ||
          (entry.customType === "pi-compact:checkpoint" && entry.data?.owner === "herdr"),
      );
      sizes.push(Buffer.byteLength(JSON.stringify(liveHerdr)));
      const reportBytes = Buffer.byteLength(JSON.stringify(reports));
      expect(sizes[round]).toBeLessThan(reportBytes);
      await writeFile(
        sessionPath,
        `${live.map((entry) => JSON.stringify(entry.type === "session" ? { ...entry, cwd } : entry)).join("\n")}\n`,
      );
    }
    expect(sizes).toHaveLength(3);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 420_000);
