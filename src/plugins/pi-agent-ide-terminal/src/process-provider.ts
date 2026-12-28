import { stripVTControlCharacters } from "node:util";
import type { AgentIdeProcessProvider } from "#src/plugins/pi-agent-ide-processes/src/registry.ts";
import {
  renderActiveTerminal,
  renderTerminalResult,
} from "#src/plugins/pi-agent-ide-terminal/src/renderer.ts";
import type { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import type { TerminalSessionSnapshot } from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

/** Expose active PTY sessions through the shared Agent IDE process registry. */
export function terminalProcessProvider(manager: TerminalSessionManager): AgentIdeProcessProvider {
  return {
    id: "terminal",
    compactionGuidance:
      'tmux("list-sessions") in a script lists every terminal session, including finished ones.',
    onDidChange: (listener) => manager.onDidChange(listener),
    list: () =>
      manager
        .list()
        .filter((session) => session.status === "running" || session.status === "stopping")
        .map((snapshot) => {
          return {
            source: snapshot.source,
            kind: "terminal",
            title: snapshot.shell.toLocaleLowerCase(),
            description: snapshot.command,
            cwd: snapshot.cwd,
            startedAt: snapshot.startedAt,
            recoveryDetail: terminalRecoveryDetail(snapshot),
            ...(snapshot.origin === undefined ? {} : { sessionId: snapshot.origin.sessionId }),
            status: snapshot.status === "stopping" ? ("stopping" as const) : ("running" as const),
            ...(snapshot.pid === undefined ? {} : { pid: snapshot.pid, owned: true }),
            ...(snapshot.remote === undefined ? {} : { remote: snapshot.remote, owned: true }),
            renderSummary: (theme) => renderActiveTerminal(snapshot, theme).split("\n"),
            renderDetail: (theme) => renderTerminalResult(snapshot, true, theme),
            sendInput: (data) => {
              // Manager publishes remote input failures on the session.
              void Promise.resolve(manager.write(snapshot.source, data)).catch(() => {});
            },
            stop: async () => {
              await manager.stop(snapshot.source, "stopped", true);
            },
          };
        }),
  };
}

function terminalRecoveryDetail(snapshot: TerminalSessionSnapshot): string {
  const output = stripVTControlCharacters(snapshot.output)
    .replaceAll(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "")
    .trimEnd();
  const tail = output.split("\n").slice(-6).join("\n");
  const excerpt = tail.length > 800 ? `…${tail.slice(-799)}` : tail;
  const elapsed = `${Math.round(snapshot.elapsedMs / 1000)}s`;
  const exit = snapshot.exitCode === undefined ? "" : ` · exit ${snapshot.exitCode}`;
  return `  ${elapsed}${exit}\n${excerpt || "(no output)"}`;
}
