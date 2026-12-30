import {
  IDE_API_VERSION,
  IDE_CORE_READY_EVENT,
  IDE_PLUGIN_REGISTER_EVENT,
  IDE_PROTOCOL,
  isIdePluginRegistrationRequest,
} from "#src/api/plugin-protocol.ts";
import { createIdeCore } from "agent-ide-axi/core/ide-core";
import { createLiveFeatureFlag } from "agent-ide-axi/core/live-feature-flag";
import { createDiagnosticDelivery } from "agent-ide-axi/core/diagnostic-delivery";
import { registerDiagnosticEntryRenderer, sendDiagnostics } from "#src/core/diagnostic-entry.ts";
import { runIdePostEditGate } from "agent-ide-axi/post-edit/gate";
import { resetRegistry } from "agent-ide-axi/toolchain/registry";
import registerCodeReview from "#src/code-review/extension.ts";
import {
  connectTextEditorPostEditHandler,
  afterPostEditScope,
} from "pi-agent-text-editor/api/post-edit";

import path from "node:path";
import { connectTextEditorPlugin } from "pi-agent-text-editor/api/connect-plugin";
import {
  TEXT_EDITOR_PROTOCOL,
  TEXT_EDITOR_API_VERSION,
} from "pi-agent-text-editor/api/plugin-protocol";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function registerPiAgentIde(pi: ExtensionAPI): Promise<void> {
  resetRegistry();
  const core = createIdeCore();
  const skipPostProcessing = createLiveFeatureFlag(pi, "pi-agent-ide-no-post-processing");
  registerDiagnosticEntryRenderer(pi);
  const unsubscribePlugins = pi.events.on(IDE_PLUGIN_REGISTER_EVENT, (request) => {
    if (!isIdePluginRegistrationRequest(request)) {
      throw new Error("Invalid pi-agent-ide plugin registration request");
    }

    request.accept(core.registerPlugin(request.plugin));
  });
  pi.on("session_shutdown", () => {
    unsubscribePlugins();
    core.diagnostics.dispose();
    resetRegistry();
  });
  connectTextEditorPostEditHandler(pi, {
    id: "pi-agent-ide",
    handler: (transaction) =>
      skipPostProcessing()
        ? Promise.resolve({ formatting: { status: "disabled" } })
        : runIdePostEditGate(transaction),
  });
  pi.events.emit(IDE_CORE_READY_EVENT, {
    protocol: IDE_PROTOCOL,
    apiVersion: IDE_API_VERSION,
  });

  await connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: "ide-diagnostics",
    setup(api) {
      api.onDidEdit((completion) => {
        if (skipPostProcessing() || completion.postProcessing === "deferred") return;
        const source = completion.resourceSource;
        // Other addresses, such as `task://`, hold no code.
        if (path.isAbsolute(source) || source.startsWith("ssh://")) {
          afterPostEditScope(() =>
            core.diagnostics.schedule(source, completion.after.content, {
              cwd: completion.cwd,
              ...(completion.parentToolCallId === undefined
                ? {}
                : { parentToolCallId: completion.parentToolCallId }),
            }),
          );
        }
      });
    },
  });
  let closed = false;
  const delivery = createDiagnosticDelivery(
    async (cwd) => {
      const notifications = await core.diagnostics.takeNotifications(cwd);
      if (closed || notifications.length === 0) return;
      sendDiagnostics(pi, notifications);
    },
    pi.getFlag("pi-agent-ide-no-diagnostic-buffer") === true ? 0 : 5000,
  );
  const unsubscribeDiagnostics = core.diagnostics.onDidChange((cwd, findings) => {
    if (findings) delivery.schedule(cwd);
  });
  pi.on("session_shutdown", () => {
    closed = true;
    delivery.dispose();
    unsubscribeDiagnostics();
  });

  await registerCodeReview(pi);
  await core.waitForPendingPlugins();
}
