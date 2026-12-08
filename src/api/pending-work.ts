import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface PendingWork {
  kind: string;
  summary: string;
  state: string;
  wakes: boolean;
  wakeOn?: string;
  startedAt: number;
  endedAt?: number;
}

/** Only the pane switch asks for writer-replacement hazards, not the sleep/park checks. */
export type PendingWorkPurpose = "pane-handoff";

/** Publish a current snapshot to any consumer without retaining a second lifecycle. */
export function publishPendingWork(
  pi: ExtensionAPI,
  snapshot: (purpose?: PendingWorkPurpose) => Iterable<PendingWork>,
): () => void {
  return pi.events.on("agent:pending-work", (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const request = value as { version?: unknown; add?: unknown; purpose?: unknown };
    if (request.version !== 1 || typeof request.add !== "function") return;
    const add = request.add as (item: PendingWork) => void;
    const purpose = request.purpose === "pane-handoff" ? request.purpose : undefined;
    for (const item of snapshot(purpose)) add(item);
  });
}
