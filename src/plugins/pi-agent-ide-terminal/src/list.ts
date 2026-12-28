import type { TerminalSessionSnapshot } from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

/** List terminal sessions for the agent: running sessions first, then the most recent. */
export function formatTerminalList(
  snapshots: readonly TerminalSessionSnapshot[],
  now = Date.now(),
): string {
  if (snapshots.length === 0) return "No terminal sessions in this Pi session.";
  const ordered = [...snapshots].sort(
    (left, right) =>
      Number(isActive(right)) - Number(isActive(left)) || right.startedAt - left.startedAt,
  );
  const running = ordered.filter(isActive).length;
  return [
    `Terminal sessions of this Pi session: ${ordered.length} (${running} running)`,
    ...ordered.map((snapshot) => formatEntry(snapshot, now)),
  ].join("\n");
}

function formatEntry(snapshot: TerminalSessionSnapshot, now: number): string {
  const state = isActive(snapshot)
    ? `${snapshot.status} · last activity ${duration(now - snapshot.lastActivityAt)} ago`
    : [
        snapshot.status,
        snapshot.exitCode === undefined ? undefined : `exit ${snapshot.exitCode}`,
        snapshot.signal === undefined ? undefined : `signal ${snapshot.signal}`,
        `ended ${duration(now - (snapshot.endedAt ?? now))} ago`,
      ]
        .filter((part): part is string => part !== undefined)
        .join(" · ");
  return [snapshot.source, state, snapshot.shell, snapshot.cwd, oneLine(snapshot.command)].join(
    " · ",
  );
}

function isActive(snapshot: TerminalSessionSnapshot): boolean {
  return snapshot.status === "running" || snapshot.status === "stopping";
}

function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.round(minutes / 60)}h`;
}

function oneLine(command: string): string {
  const line = command.replaceAll(/\s+/gu, " ").trim();
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}
