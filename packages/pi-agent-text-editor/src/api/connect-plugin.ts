import type { Host } from "agent-ide-host";

import {
  isTextEditorCoreReady,
  TEXT_EDITOR_CORE_READY_EVENT,
  TEXT_EDITOR_PLUGIN_REGISTER_EVENT,
  type TextEditorPlugin,
  type TextEditorPluginRegistrationRequest,
} from "#src/api/plugin-protocol.ts";

export function connectTextEditorPlugin(
  host: Host,
  plugin: TextEditorPlugin,
): void | Promise<void> {
  const announce = (): Promise<void> | undefined => {
    let registration: Promise<void> | undefined;
    const request = {
      plugin,
      accept(value): void {
        if (registration !== undefined) {
          throw new Error(`Plugin ${plugin.id} registration was accepted more than once`);
        }

        registration = value;
      },
    } satisfies TextEditorPluginRegistrationRequest;

    host.events.emit(TEXT_EDITOR_PLUGIN_REGISTER_EVENT, request);
    return registration;
  };

  let unsubscribe = (): void => {};
  unsubscribe = host.events.on(TEXT_EDITOR_CORE_READY_EVENT, (ready) => {
    if (!isTextEditorCoreReady(ready)) {
      throw new Error("Invalid pi-agent-text-editor core readiness event");
    }

    const registration = announce();

    if (registration === undefined) {
      throw new Error("pi-agent-text-editor core announced readiness without accepting the plugin");
    }

    unsubscribe();
    void registration.catch(() => {});
  });
  host.on("session_shutdown", unsubscribe);

  const registration = announce();

  if (registration === undefined) {
    return;
  }

  unsubscribe();
  return registration;
}
