import { describe, expect, it } from "vitest";
import { snapshotWait } from "#herdr/wait.ts";
import { snapshotRecovery } from "#herdr/recovery.ts";
import { snapshotOwnership } from "#herdr/ownership-events.ts";

const checkpoint = (id: string, state: unknown) => ({
  id,
  type: "custom",
  customType: "pi-compact:checkpoint",
  data: { version: 1, owner: "herdr", state },
});
const context = (branch: unknown[], entries = branch) =>
  ({
    sessionManager: { getBranch: () => branch, getEntries: () => entries },
  }) as never;

describe("Herdr secondary checkpoint state", () => {
  it("keeps branch-local waits while applying closures from other branches and checkpoints", () => {
    const saved = { requestId: "open", sources: ["herdr:t1"], targets: [], startedAt: 1 };
    const prior = checkpoint("c1", {
      wait: { open: [saved, { ...saved, requestId: "closed" }], closed: [] },
    });
    const other = checkpoint("c2", {
      wait: { open: [{ ...saved, requestId: "other" }], closed: ["closed"] },
    });
    const ctx = context([prior], [prior, other]);
    expect(snapshotWait(ctx)).toEqual({ open: [saved], closed: ["closed"] });
    expect(snapshotWait(context([checkpoint("c3", { wait: snapshotWait(ctx) })])).open).toEqual([
      saved,
    ]);
  });

  it("retains recovery and tool receipts across repeated checkpoints without merging other branches", () => {
    const receipt = JSON.stringify(["request", "1"]);
    const previous = checkpoint("c1", {
      recovery: { recovery: [receipt], tool: [], wakeFailures: [] },
    });
    const tool = {
      id: "t1",
      type: "message",
      message: {
        role: "toolResult",
        toolName: "replicate",
        details: { herdrReceipts: [{ id: "tool", revision: "2" }] },
      },
    };
    const snapshot = snapshotRecovery(context([previous, tool]));
    expect(snapshot.recovery).toEqual([receipt]);
    expect(snapshot.tool).toEqual([JSON.stringify(["tool", "2"])]);
    expect(snapshotRecovery(context([checkpoint("c2", { recovery: snapshot })]))).toEqual(snapshot);
  });

  it("remembers ownership deliveries from other branches and earlier checkpoints", () => {
    const prior = checkpoint("c1", { ownership: { receipts: [JSON.stringify(["old", "s"])] } });
    const message = {
      type: "custom_message",
      customType: "herdr-replica",
      details: { ownershipEventId: "new", ownershipRecipientSession: "s" },
    };
    const state = snapshotOwnership(context([], [prior, message]));
    expect(state.receipts).toEqual([JSON.stringify(["old", "s"]), JSON.stringify(["new", "s"])]);
    expect(snapshotOwnership(context([], [checkpoint("c2", { ownership: state })]))).toEqual(state);
  });
});
