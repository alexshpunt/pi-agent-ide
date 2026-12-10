import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { snapshotOwnership, record, STOP_MESSAGE, TRANSFER_MESSAGE } from "./ownership-events.ts";
import { snapshotRecovery } from "./recovery.ts";
import { snapshotWait } from "./wait.ts";
import type { ReplicaWatcher } from "./replicate.ts";

/** Commit a checkpoint synchronously: pi-compact does not wait for event handlers. */
export function registerCheckpoint(pi: ExtensionAPI, watcher: ReplicaWatcher): void {
  pi.events.on("pi-compact:prepare-checkpoints", (event: unknown) => {
    const ctx = record(event)?.ctx as ExtensionContext | undefined;
    if (!ctx?.sessionManager) return;
    const types = [STOP_MESSAGE, TRANSFER_MESSAGE];
    const covers = ctx.sessionManager
      .getBranch()
      .flatMap((entry) =>
        (entry.type === "custom" || entry.type === "custom_message") &&
        types.includes(entry.customType)
          ? [entry.id]
          : [],
      );
    const state = {
      replica: watcher.snapshot(ctx),
      wait: snapshotWait(ctx),
      recovery: snapshotRecovery(ctx),
      ownership: snapshotOwnership(ctx),
    };
    pi.appendEntry("pi-compact:checkpoint", { version: 1, owner: "herdr", types, covers, state });
  });
}
