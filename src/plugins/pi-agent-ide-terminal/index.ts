import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerIdeCapability } from "#src/api/capabilities.ts";
import { publishPendingWork } from "#src/api/pending-work.ts";
import { connectAgentDocumentation, loadPackagedAgentGuide } from "pi-agent-documentation";
import {
  forgetReloadResource,
  retainReloadResource,
  takeReloadResource,
} from "#src/core/reload-resource-store.ts";
import { agentIdeProcessRegistry } from "#src/plugins/pi-agent-ide-processes/src/registry.ts";
import { terminalProcessProvider } from "#src/plugins/pi-agent-ide-terminal/src/process-provider.ts";
import { terminalPendingWork } from "#src/plugins/pi-agent-ide-terminal/src/pending.ts";
import { registerTerminalResources } from "#src/plugins/pi-agent-ide-terminal/src/resources.ts";
import { registerTerminalSearch } from "#src/plugins/pi-agent-ide-terminal/src/search.ts";
import {
  compactFinishedScreens,
  TerminalSessionManager,
} from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { observeQueuedSteering } from "#src/plugins/pi-agent-ide-terminal/src/steering.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { registerTerminalTools } from "#src/plugins/pi-agent-ide-terminal/src/tools.ts";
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

/** Register the platform-aware terminal runner and shell session resources. */
export default async function registerTerminal(
  pi: ExtensionAPI,
  context?: BuiltinExtensionContext,
): Promise<void> {
  connectAgentDocumentation(pi, [
    await loadPackagedAgentGuide({
      id: "terminal",
      description: "Foreground and background commands, shell resources, and processes",
      triggers: [
        // A plain command needs no guide.
        ...["bash", "powershell"].map((tool) => ({
          tool,
          enabledArgument: "background",
        })),
        ...["read", "search", "write", "insert", "delete", "move"].map((tool) => ({
          tool,
          resourcePrefixes: ["shell:"],
        })),
      ],
    }),
  ]);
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

  // Listing and searching `shell:` cover the sessions this Pi session started.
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
  await Promise.all([
    registerTerminalResources(pi, manager, currentSessionId),
    registerTerminalSearch(pi, manager, currentSessionId),
  ]);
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

  const editingGuideline =
    "For shell:<session> resources, write sends exact terminal input, insert sends named keys at end, and delete terminates and removes the session. replace is unsupported.";
  registerIdeCapability(pi, {
    version: 1,
    id: "terminal",
    tools: ["bash", "powershell"],
    schemas: {
      read: {
        parameters: {
          path: "shell: — terminal sessions started in this Pi session; shell:<session> — status and output tail.",
          views:
            "On shell:<session>: image[:scale=S] — screen image; sequence[:duration=D,interval=I,scale=S] — frames over time. Duration and interval are in seconds (defaults: 2 and 0.5); up to 10 s and 20 frames.",
        },
      },
      search: {
        promptGuidelines: [
          "path shell:<session> searches the retained text output of that terminal, including rows outside its current screen; path shell: searches every terminal session of this Pi session.",
        ],
      },
      write: {
        parameters: {
          path: "shell:<session> types into that terminal.",
          content: "For shell:<session>, exact input; Enter is not added.",
        },
        promptGuidelines: [editingGuideline],
      },
      insert: {
        parameters: {
          path: "shell:<session> sends keys to that terminal.",
          after: "Omit both after and before for shell:<session>.",
          text: "For shell:<session>: named keys and chords such as Enter, Ctrl+C, Up, or caret forms such as ^C, separated by spaces or commas.",
        },
        promptGuidelines: [editingGuideline],
      },
      delete: {
        parameters: { path: "shell:<session> ends that session." },
        promptGuidelines: [editingGuideline],
      },
      move: {
        parameters: {
          path: "shell:<session> with target shell:<name> renames that terminal session.",
        },
      },
    },
  });

  let removeSteeringObserver = (): void => {};
  pi.on("session_start", async (_event, context) => {
    ui.bind(context);
    removeSteeringObserver();
    removeSteeringObserver = observeQueuedSteering((session) => {
      if (session.sessionManager === context.sessionManager) releaseForegroundWaits();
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
