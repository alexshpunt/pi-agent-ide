import { randomUUID } from "node:crypto";
import type { BrokerState, PendingCi } from "./store.ts";

const UNHEARD_AFTER_MS = 120_000;
/** Clear receiver availability notices without deleting other alarm types. */
export function clearReceiverAlarms(state: BrokerState): void {
  state.pending = state.pending.filter(
    (event) =>
      event.project !== ":alarms" ||
      (event.alarmSource !== "receiver" && !event.message.startsWith("VPS receiver ")),
  );
}
/** Tag notifications persisted before unheard-red tracking was introduced. */
export function migratePending(state: BrokerState): boolean {
  let changed = false;
  for (const event of state.pending) {
    // A local notice has free text, which can look like a red CI message.
    if (event.kind || event.project === ":alarms" || event.source === "local") continue;
    const match = /^CI (red|green again): ([^\s]+) /u.exec(event.message);
    if (!match) continue;
    event.kind = match[1] === "red" ? "red" : "green";
    event.repository = match[2].toLowerCase();
    if (event.kind === "green") cancelUnheard(state, event.project, event.repository);
    changed = true;
  }
  return changed;
}

/** Update unanswered red timers and append durable alarm notices. */
export function advanceUnheard(
  state: BrokerState,
  listening: (project: string) => boolean,
  now = Date.now(),
): { changed: boolean; notices: PendingCi[] } {
  let changed = false;
  const notices: PendingCi[] = [];
  for (const event of state.pending) {
    if (
      event.kind !== "red" ||
      !event.repository ||
      event.unheardCancelled ||
      event.unheardNotified
    )
      continue;
    if (listening(event.project)) {
      if (event.unheardSince !== undefined) {
        delete event.unheardSince;
        changed = true;
      }
      continue;
    }
    if (event.unheardSince === undefined) {
      event.unheardSince = now;
      changed = true;
    }
    if (now - event.unheardSince >= UNHEARD_AFTER_MS) {
      event.unheardNotified = true;
      changed = true;
      notices.push({
        type: "ci",
        id: randomUUID(),
        project: ":alarms",
        createdAt: now,
        message: `${event.source === "deploy" ? "failed deploy" : "red CI"} in ${event.repository} (${event.project}), no listener connected`,
      });
    }
  }
  state.pending.push(...notices);
  return { changed, notices };
}

/** A recovery cancels unheard alarms for earlier red events, not their delivery. */
export function cancelUnheard(state: BrokerState, project: string, repository: string): void {
  for (const event of state.pending) {
    if (
      event.kind === "red" &&
      event.source !== "deploy" &&
      event.project === project &&
      event.repository === repository
    )
      event.unheardCancelled = true;
  }
}
