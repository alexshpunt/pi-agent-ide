import type { Host } from "agent-ide-host";
import { connectAgentDocumentation, loadPackagedAgentGuide } from "pi-agent-documentation";
import { publishPendingWork } from "#src/api/pending-work.ts";
import {
  forgetReloadResource,
  retainReloadResource,
  takeReloadResource,
} from "#src/core/reload-resource-store.ts";
import { agentIdeProcessRegistry } from "#src/processes/registry.ts";
import { terminalProcessProvider } from "#src/terminal/process-provider.ts";
import { terminalPendingWork } from "#src/terminal/pending.ts";
import { compactFinishedScreens, TerminalSessionManager } from "#src/terminal/session-manager.ts";
import { resolveShellProfile } from "#src/terminal/shell-profile.ts";
import { registerTerminalTools } from "#src/terminal/tools.ts";
import { registerTmuxTool } from "#src/terminal/tmux/tool.ts";
import { OutputWatches } from "#src/terminal/output-watches.ts";
import { TerminalNotices } from "#src/terminal/notices.ts";
import { registerTerminalOrigins } from "#src/terminal/origin.ts";
import { TerminalBridge, takeBridgeEndpoint } from "#src/terminal/bridge/terminal-bridge.ts";
import { registerScriptFunction } from "pi-agent-text-editor/api/codemode-script";
import { shellInputSource } from "#src/terminal/shell-input.build-time.ts";
import { resolvePiAgentIdeExtensionsConfigPaths } from "#src/settings/extensions-config.ts";
import { readSshTargets, resolveSshConfigPaths } from "#src/backend/config.ts";
import { SshBackendRegistry } from "#src/backend/registry.ts";

export interface Terminals {
  /** Ends the waits of the running tool calls, because the user wrote a message. */
  releaseWaits(): void;
}

/** Register the shell tools and tmux, which controls their terminal sessions. */
export default async function registerTerminal(host: Host): Promise<Terminals> {
  const manager =
    takeReloadResource("terminal", TerminalSessionManager) ?? new TerminalSessionManager();
  // A retained manager can have the previous implementation across /reload.
  const removeScreenCompaction = compactFinishedScreens(manager);
  const profile = resolveShellProfile();
  const targets = new SshBackendRegistry(
    await readSshTargets(resolveSshConfigPaths(resolvePiAgentIdeExtensionsConfigPaths())),
  );
  const watches = new OutputWatches(host);
  const removeWatchListeners = [
    manager.onDidChange((session) => watches.outputCame(session)),
    manager.onDidComplete((session) => watches.ended(session)),
  ];
  const notices = new TerminalNotices(host, manager);
  const removeProcessProvider = agentIdeProcessRegistry(host).add(terminalProcessProvider(manager));

  // tmux lists the sessions that this Pi session started.
  let ownerSessionId: string | undefined;
  const currentSessionId = (): string | undefined => ownerSessionId;
  const removePendingPublisher = publishPendingWork(host, (purpose) =>
    terminalPendingWork(manager, ownerSessionId, Date.now(), purpose),
  );
  // A GUI host that started this Pi passes a private endpoint in the environment.
  const bridgeEndpoint = takeBridgeEndpoint();
  const bridge =
    bridgeEndpoint === undefined
      ? undefined
      : new TerminalBridge(manager, bridgeEndpoint, currentSessionId, (session) =>
          notices.stopByUser(session),
        );
  host.on("session_start", (_event, context) => {
    ownerSessionId = context.sessionManager.getSessionId();
    bridge?.ownerChanged();
  });
  const releaseForegroundWaits = registerTerminalTools(
    host,
    manager,
    profile,
    notices,
    targets,
    registerTerminalOrigins(host),
  );
  // The shell of the other OS is hidden without a target for it, so it adds nothing.
  for (const name of ["bash", "powershell"]) registerScriptFunction(host, name, shellInputSource);
  const releaseTmuxWaits = registerTmuxTool(host, manager, watches, currentSessionId);

  connectAgentDocumentation(host, [
    await loadPackagedAgentGuide({
      id: "terminal",
      description: "Commands, terminal sessions and tmux",
    }),
  ]);

  host.on("session_start", async (_event, context) => {
    notices.bind(context);
    // Lines can wait since before a reload.
    for (const { id } of manager.list()) {
      const session = manager.getById(id);
      if (session !== undefined) watches.outputCame(session);
    }
    const delivered = new Set<string>();
    for (const entry of context.sessionManager.getBranch()) {
      if (entry.type !== "custom_message" || entry.customType !== "terminal-completion") continue;
      const details: unknown = entry.details;
      if (
        typeof details !== "object" ||
        details === null ||
        !("sessions" in details) ||
        !Array.isArray(details.sessions)
      )
        continue;
      for (const item of details.sessions as unknown[]) {
        if (
          typeof item === "object" &&
          item !== null &&
          "id" in item &&
          typeof item.id === "string"
        )
          delivered.add(item.id);
        // A command of an earlier Pi process keeps its number.
        const number = numberOf(item);
        if (number !== undefined) manager.reserveNumbers(number);
      }
    }
    // A manager retained across /reload may still have the previous class implementation.
    if (typeof manager.adoptCore === "function")
      await manager.adoptCore(context.sessionManager.getSessionId(), profile, delivered);
  });
  host.on("agent_settled", (_event, context) => notices.onAgentSettled(context));
  host.on("session_shutdown", async (event) => {
    removePendingPublisher();
    removeScreenCompaction();
    bridge?.dispose();
    notices.dispose();
    for (const removeListener of removeWatchListeners) removeListener();
    watches.dispose();
    removeProcessProvider();
    if (event.reason !== "quit") {
      retainReloadResource("terminal", manager);
      return;
    }
    forgetReloadResource("terminal", manager);
    await manager.dispose();
  });
  return {
    releaseWaits() {
      releaseForegroundWaits();
      releaseTmuxWaits();
    },
  };
}

function numberOf(session: unknown): number | undefined {
  if (typeof session !== "object" || session === null || !("source" in session)) return undefined;
  return /^\d{1,9}$/u.test(String(session.source)) ? Number(session.source) : undefined;
}
