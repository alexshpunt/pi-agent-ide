import type { Host } from "agent-ide-host";

import {
  isTextEditorPluginRegistrationRequest,
  TEXT_EDITOR_API_VERSION,
  TEXT_EDITOR_CORE_READY_EVENT,
  TEXT_EDITOR_PLUGIN_REGISTER_EVENT,
  TEXT_EDITOR_PROTOCOL,
} from "#src/api/plugin-protocol.ts";
import {
  isTextPostEditHandlerRegistrationRequest,
  TEXT_EDITOR_POST_EDIT_REGISTER_EVENT,
} from "#src/api/post-edit.ts";
import { createTextEditorCore, type TextEditorCore } from "#src/core/text-editor-core.ts";
import { withEditFunction } from "#src/edit/edit-script.ts";
import { createEditTool } from "#src/edit/edit-tool.ts";
import { ScriptEdits } from "#src/edit/script-edits.ts";
import { SeenFiles } from "#src/edit/seen-files.ts";
import { registerTextEditOrigins } from "./text-edit-origin.ts";

export default async function registerTextEditorCore(host: Host): Promise<TextEditorCore> {
  const seen = new SeenFiles(host);
  const core = createTextEditorCore();
  core.onDidEdit((completion) => seen.saved(completion));
  registerTextEditOrigins(host, core);
  const tool = createEditTool(core, new ScriptEdits(host, core), seen);
  host.registerTool(tool);
  const isCallable = () =>
    host.getAllTools().some(({ name, exposure }) => name === tool.name && exposure !== "hidden");
  // The script function `write` replaces Pi's own tool, which would write past this extension.
  host.registerTool({
    ...tool,
    name: "write",
    label: "Write",
    description: "",
    exposure: "hidden",
  });
  host.on("before_agent_start", async () => {
    await core.waitForPendingPlugins();
    // Pi copies the description when it registers a tool, and it tells what happens with a changed file.
    if (isCallable()) host.registerTool(tool);
  });
  host.on("tool_call", (event) => {
    if (event.toolName !== "codemode" || typeof event.input.code !== "string") return;
    if (isCallable()) event.input.code = withEditFunction(event.input.code);
  });

  const unsubscribeRegistration = host.events.on(TEXT_EDITOR_PLUGIN_REGISTER_EVENT, (request) => {
    if (!isTextEditorPluginRegistrationRequest(request)) {
      throw new Error("Invalid pi-agent-text-editor plugin registration request");
    }

    request.accept(core.registerPlugin(request.plugin));
  });
  host.on("session_shutdown", unsubscribeRegistration);
  const unsubscribePostEdit = host.events.on(TEXT_EDITOR_POST_EDIT_REGISTER_EVENT, (request) => {
    if (!isTextPostEditHandlerRegistrationRequest(request)) {
      throw new Error("Invalid pi-agent-text-editor post-edit handler registration request");
    }

    request.accept(core.registerPostEditHandler(request.registration));
  });
  host.on("session_shutdown", unsubscribePostEdit);
  host.events.emit(TEXT_EDITOR_CORE_READY_EVENT, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
  });

  await core.waitForPendingPlugins();
  return core;
}
