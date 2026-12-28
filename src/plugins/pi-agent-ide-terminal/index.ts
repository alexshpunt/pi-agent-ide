import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAgentDocumentation, loadPackagedAgentGuide } from "pi-agent-documentation";
import { registerIdeCapability } from "#src/api/capabilities.ts";
import { publishPendingWork } from "#src/api/pending-work.ts";
import {
  forgetReloadResource,
  retainReloadResource,
  takeReloadResource,
} from "#src/core/reload-resource-store.ts";
import { agentIdeProcessRegistry } from "#src/plugins/pi-agent-ide-processes/src/registry.ts";
import { terminalProcessProvider } from "#src/plugins/pi-agent-ide-terminal/src/process-provider.ts";
import { terminalPendingWork } from "#src/plugins/pi-agent-ide-terminal/src/pending.ts";
import {
  compactFinishedScreens,
  TerminalSessionManager,
} from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { observeQueuedSteering } from "#src/plugins/pi-agent-ide-terminal/src/steering.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { registerTerminalTools } from "#src/plugins/pi-agent-ide-terminal/src/tools.ts";
import { registerTmuxTool } from "#src/plugins/pi-agent-ide-terminal/src/tmux/tool.ts";
import { TerminalUi } from "#src/plugins/pi-agent-ide-terminal/src/ui.ts";
import { registerTerminalOrigins } from "#src/plugins/pi-agent-ide-terminal/src/origin.ts";
import {
  TerminalBridge,
  takeBridgeEndpoint,
} from "#src/plugins/pi-agent-ide-terminal/src/bridge/terminal-bridge.ts";
import { registerScriptFunction } from "pi-agent-text-editor/api/codemode-script";
import { shellInputSource } from "#src/plugins/pi-agent-ide-terminal/src/shell-input.build-time.ts";
import { toolPresentation } from "#src/composite/presentation.ts";
import type { BuiltinExtensionContext } from "#src/composite/selection.ts";
import { resolvePiAgentIdeExtensionsConfigPaths } from "#src/composite/extensions-config.ts";
import { readSshTargets, resolveSshConfigPaths } from "#src/backend/config.ts";
import { SshBackendRegistry } from "#src/backend/registry.ts";

/** Register the shell tools and tmux, which controls their terminal sessions. */
export default async function registerTerminal(
  pi: ExtensionAPI,
  context?: BuiltinExtensionContext,
): Promise<void> {
  const manager =
    takeReloadResource("terminal", TerminalSessionManager) ?? new TerminalSessionManager();
  // A retained manager can have the previous implementation across /reload.
  const removeScreenCompaction = compactFinishedScreens(manager);
  const profile = resolveShellProfile();
  const targets = new SshBackendRegistry(
    await readSshTargets(resolveSshConfigPaths(resolvePiAgentIdeExtensionsConfigPaths())),
  );
  const ui = new TerminalUi(pi, manager);
  const removeProcessProvider = agentIdeProcessRegistry(pi).add(terminalProcessProvider(manager));

  // tmux lists the sessions that this Pi session started.
  let ownerSessionId: string | undefined;
  const currentSessionId = (): string | undefined => ownerSessionId;
  const removePendingPublisher = publishPendingWork(pi, (purpose) =>
    terminalPendingWork(manager, ownerSessionId, Date.now(), purpose),
  );
  // A GUI host that started this Pi passes a private endpoint in the environment.
  const bridgeEndpoint = takeBridgeEndpoint();
  const bridge =
    bridgeEndpoint === undefined
      ? undefined
      : new TerminalBridge(manager, bridgeEndpoint, currentSessionId, (session) =>
          ui.stopByUser(session),
        );
  pi.on("session_start", (_event, context) => {
    ownerSessionId = context.sessionManager.getSessionId();
    bridge?.ownerChanged();
  });
  const presentation = () => toolPresentation(context?.preferences["ui.terminal"]);
  const releaseForegroundWaits = registerTerminalTools(
    pi,
    manager,
    profile,
    ui,
    presentation,
    targets,
    registerTerminalOrigins(pi),
  );
  // A tool that is not registered on this machine has no effect.
  for (const name of ["bash", "powershell"]) registerScriptFunction(pi, name, shellInputSource);
  const releaseTmuxWaits = registerTmuxTool(pi, manager, currentSessionId);

  connectAgentDocumentation(pi, [
    await loadPackagedAgentGuide({
      id: "terminal",
      description: "Commands, terminal sessions and tmux",
      triggers: [{ tool: "read", resourcePrefixes: ["docs:terminal"] }],
    }),
  ]);
  registerIdeCapability(pi, {
    version: 1,
    id: "terminal",
    tools: ["bash", "powershell", "tmux"],
    schemas: {},
  });

  let removeSteeringObserver = (): void => {};
  pi.on("session_start", async (_event, context) => {
    ui.bind(context);
    removeSteeringObserver();
    removeSteeringObserver = observeQueuedSteering((session) => {
      if (session.sessionManager !== context.sessionManager) return;
      releaseForegroundWaits();
      releaseTmuxWaits();
    });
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
  pi.on("agent_settled", (_event, context) => ui.onAgentSettled(context));
  pi.on("session_shutdown", async (event) => {
    removePendingPublisher();
    removeScreenCompaction();
    bridge?.dispose();
    removeSteeringObserver();
    ui.dispose();
    removeProcessProvider();
    if (event.reason !== "quit") {
      retainReloadResource("terminal", manager);
      return;
    }
    forgetReloadResource("terminal", manager);
    await manager.dispose();
  });
}

function numberOf(session: unknown): number | undefined {
  if (typeof session !== "object" || session === null || !("source" in session)) return undefined;
  return /^\d{1,9}$/u.test(String(session.source)) ? Number(session.source) : undefined;
}
