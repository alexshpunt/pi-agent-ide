import {
  IDE_API_VERSION,
  IDE_CORE_READY_EVENT,
  IDE_PLUGIN_REGISTER_EVENT,
  IDE_PROTOCOL,
  isIdePluginRegistrationRequest,
} from "#src/api/plugin-protocol.ts";
import { createIdeCore } from "#src/core/ide-core.ts";
import { createLiveFeatureFlag } from "#src/core/live-feature-flag.ts";
import { createDiagnosticDelivery } from "#src/core/diagnostic-delivery.ts";
import { sendDiagnostics } from "./diagnostic-notice.ts";
import { runIdePostEditGate } from "#src/post-edit/gate.ts";
import { resetRegistry } from "#src/toolchain/registry.ts";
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

import type { Host } from "agent-ide-host";

/** The core of the IDE: its plugins, and the errors that a language server or a linter finds after an edit. */
export default async function registerIdeCore(host: Host): Promise<void> {
  resetRegistry();
  const core = createIdeCore();
  const skipPostProcessing = createLiveFeatureFlag(host, "pi-agent-ide-no-post-processing");
  const unsubscribePlugins = host.events.on(IDE_PLUGIN_REGISTER_EVENT, (request) => {
    if (!isIdePluginRegistrationRequest(request)) {
      throw new Error("Invalid pi-agent-ide plugin registration request");
    }

    request.accept(core.registerPlugin(request.plugin));
  });
  host.on("session_shutdown", () => {
    unsubscribePlugins();
    core.diagnostics.dispose();
    resetRegistry();
  });
  connectTextEditorPostEditHandler(host, {
    id: "pi-agent-ide",
    handler: (transaction) =>
      skipPostProcessing()
        ? Promise.resolve({ formatting: { status: "disabled" } })
        : runIdePostEditGate(transaction),
    explain: () => (skipPostProcessing() ? undefined : core.explainEdits()),
  });
  host.events.emit(IDE_CORE_READY_EVENT, {
    protocol: IDE_PROTOCOL,
    apiVersion: IDE_API_VERSION,
  });

  await connectTextEditorPlugin(host, {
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
              // Nothing uses a file that did not exist.
              ...(completion.existed ? { before: completion.before.content } : {}),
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
      sendDiagnostics(host, notifications);
    },
    host.getFlag("pi-agent-ide-no-diagnostic-buffer") === true ? 0 : 5000,
  );
  const unsubscribeDiagnostics = core.diagnostics.onDidChange((cwd, findings) => {
    if (findings) delivery.schedule(cwd);
  });
  host.on("session_shutdown", () => {
    closed = true;
    delivery.dispose();
    unsubscribeDiagnostics();
  });

  await core.waitForPendingPlugins();
}
