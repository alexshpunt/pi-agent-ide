import type { PendingWork, PendingWorkPurpose } from "agent-ide-axi/api/pending-work";
import type { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";

/** Include active background sessions and recent completions belonging to this Pi session. */
export function terminalPendingWork(
  manager: TerminalSessionManager,
  ownerSessionId?: string,
  now = Date.now(),
  purpose?: PendingWorkPurpose,
): PendingWork[] {
  if (!ownerSessionId) return [];
  if (purpose === "pane-handoff") return handoffWork(manager, ownerSessionId);
  return manager.list().flatMap((snapshot) => {
    const session = manager.getById(snapshot.id);
    if (!session?.background || session.origin?.sessionId !== ownerSessionId) return [];
    const running = session.status === "running" || session.status === "stopping";
    if (!running && (!session.endedAt || now - session.endedAt > 300_000)) return [];
    const state = running
      ? session.status
      : `finished${session.exitCode === undefined ? "" : `, exit ${session.exitCode}`}`;
    return [
      {
        kind: "shell",
        summary: `${session.source}: ${session.command.split(/\r?\n/u)[0]} · ${session.cwd}`,
        state,
        wakes: running || !session.completionDelivered,
        wakeOn: "completion",
        startedAt: session.startedAt,
        ...(session.endedAt === undefined ? {} : { endedAt: session.endedAt }),
      },
    ];
  });
}

function handoffWork(manager: TerminalSessionManager, ownerSessionId: string): PendingWork[] {
  const pendingStarts =
    typeof manager.pendingRemoteStarts === "function"
      ? manager.pendingRemoteStarts(ownerSessionId)
      : [];
  const starts = pendingStarts.map((startedAt) => ({
    kind: "shell",
    summary: "Remote terminal",
    state: "starting",
    wakes: false,
    startedAt,
  }));
  const sessions = manager.list().flatMap((snapshot) => {
    const session = manager.getById(snapshot.id);
    if (!session?.background || session.origin?.sessionId !== ownerSessionId) return [];
    const active = session.status === "running" || session.status === "stopping";
    if (!active && session.completionDelivered) return [];
    // The guard needs the lifecycle state, not the command, output, or recent history cutoff.
    return [
      {
        kind: "shell",
        summary: "Background terminal",
        state: active ? session.status : "delivering",
        wakes: true,
        startedAt: session.startedAt,
      },
    ];
  });
  return [...starts, ...sessions];
}
