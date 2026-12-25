import type { PendingWork } from "#src/api/pending-work.ts";
import type { DebugSessionManager } from "./session-manager.ts";

/** Publish one hold for each debugger session that has not ended. */
export function debuggerPendingWork(manager: DebugSessionManager): PendingWork[] {
  return manager.pendingSessions().map((session) => ({
    kind: "debugger",
    summary: `${session.source} ${session.options.program}`,
    state: session.status,
    wakes: false,
    startedAt: session.startedAt,
  }));
}
