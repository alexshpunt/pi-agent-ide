import type { PendingWork } from "#src/api/pending-work.ts";
import type { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";

/** Include active background sessions and recent completions belonging to this Pi session. */
export function terminalPendingWork(
  manager: TerminalSessionManager,
  ownerSessionId?: string,
  now = Date.now(),
): PendingWork[] {
  if (!ownerSessionId) return [];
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
