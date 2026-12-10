import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  snapshotOwnership,
  record,
  STOP_MESSAGE,
  TRANSFER_ENTRY,
  TRANSFER_MESSAGE,
} from "./ownership-events.ts";
import { snapshotRecovery } from "./recovery.ts";
import { snapshotWait } from "./wait.ts";
import {
  HELPER_ACTIVE,
  HELPER_IDENTITY,
  HELPER_WAKE_RESET,
  REPLICA_CLOSED,
  type ReplicaWatcher,
} from "./replicate.ts";

/** Commit a checkpoint synchronously: pi-compact does not wait for event handlers. */
export function registerCheckpoint(pi: ExtensionAPI, watcher: ReplicaWatcher): void {
  pi.events.on("pi-compact:prepare-checkpoints", (event: unknown) => {
    const request = record(event);
    const ctx = request?.ctx as ExtensionContext | undefined;
    if (!ctx?.sessionManager) return;
    // Older pi-compact retains other branches, whose session-wide replay still needs these records.
    const archivesBranches = request?.archivesOtherBranches === true;
    const types = [STOP_MESSAGE, TRANSFER_MESSAGE];
    if (archivesBranches) {
      types.push(TRANSFER_ENTRY, HELPER_ACTIVE, HELPER_WAKE_RESET, HELPER_IDENTITY, REPLICA_CLOSED);
    }
    // A transfer is session-wide: its reports can still affect a different branch.
    // A branch-local checkpoint cannot replace those reports on that other branch.
    const transferred = new Set<string>();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== TRANSFER_ENTRY) continue;
      const terminal = record(record(entry.data)?.target)?.terminal;
      if (typeof terminal === "string") transferred.add(terminal);
    }
    const covers = ctx.sessionManager.getBranch().flatMap((entry) => {
      if (
        (entry.type !== "custom" && entry.type !== "custom_message") ||
        !types.includes(entry.customType)
      )
        return [];
      if (
        !archivesBranches &&
        entry.type === "custom_message" &&
        entry.customType === STOP_MESSAGE
      ) {
        const details = record(entry.details);
        if (
          record(details?.ownershipEpoch) &&
          typeof details?.terminal === "string" &&
          transferred.has(details.terminal)
        )
          return [];
      }
      return [entry.id];
    });
    const state = {
      replica: watcher.snapshot(ctx),
      wait: snapshotWait(ctx),
      recovery: snapshotRecovery(ctx),
      ownership: snapshotOwnership(ctx),
    };
    pi.appendEntry("pi-compact:checkpoint", { version: 1, owner: "herdr", types, covers, state });
  });
}
