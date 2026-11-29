import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface PendingItem {
  kind: string;
  summary: string;
  state: string;
  wakes: boolean | null;
  wakeOn?: string;
  startedAt: number;
}

export function publishPending(
  pi: ExtensionAPI,
  snapshot: () => Iterable<PendingItem>,
): () => void {
  return pi.events.on("agent:pending-work", (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const request = value as { version?: unknown; add?: unknown };
    if (request.version !== 1 || typeof request.add !== "function") return;
    const add = request.add as (item: PendingItem) => void;
    for (const item of snapshot()) add(item);
  });
}
