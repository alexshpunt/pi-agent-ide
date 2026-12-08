import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { age } from "./timeline.ts";

export interface PendingItem {
  kind: string;
  summary: string;
  state: string;
  wakes: boolean | null;
  wakeOn?: string;
  startedAt: number;
  paneHandoff?: "restore-from-session";
}

/** What the pending list needs to know about a followed helper. */
export interface FollowedHelper {
  kind: string;
  name: string;
  /** When the helper was launched. */
  startedAt: number;
  status: string;
  /** When `status` last changed. */
  statusSince: number;
  wakes: boolean | null;
}

/** Record a status and when it began; the same status again keeps its start. */
export function enterStatus(
  helper: Pick<FollowedHelper, "status" | "statusSince">,
  status: string,
  now = Date.now(),
): void {
  if (helper.status === status) return;
  helper.status = status;
  helper.statusSince = now;
}

/**
 * The pending item of a followed helper. Its age counts from the last status change, so a fresh
 * stop does not read as a long idle; the launch age stays beside the address.
 */
export function helperPendingItem(
  helper: FollowedHelper,
  source: string,
  now = Date.now(),
): PendingItem {
  return {
    kind: helper.kind,
    summary: `${helper.name} · ${source} (started ${age(now - helper.startedAt)} ago)`,
    state: helper.status,
    wakes: helper.wakes,
    wakeOn: "its next stop",
    startedAt: helper.statusSince,
    // The watcher rebuilds following from the saved session and App ownership.
    paneHandoff: "restore-from-session",
  };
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
