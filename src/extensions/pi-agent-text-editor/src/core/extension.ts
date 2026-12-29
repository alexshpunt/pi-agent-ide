import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { declareScriptFunction } from "#src/api/codemode-script.ts";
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

export default async function registerTextEditorCore(pi: ExtensionAPI): Promise<TextEditorCore> {
  const seen = new SeenFiles(pi);
  const core = createTextEditorCore();
  core.onDidEdit((completion) => seen.saved(completion));
  registerTextEditOrigins(pi, core);
  const tool = createEditTool(core, new ScriptEdits(pi, core), seen);
  pi.registerTool(tool);
  declareScriptFunction(pi, tool.name);
  // The script function `write` replaces Pi's own tool, which would write past this extension.
  pi.registerTool({ ...tool, name: "write", label: "Write", exposure: "hidden" });
  pi.on("tool_call", (event) => {
    if (event.toolName !== "codemode" || typeof event.input.code !== "string") return;
    if (pi.getAllTools().some(({ name, exposure }) => name === "edit" && exposure !== "hidden"))
      event.input.code = withEditFunction(event.input.code);
  });

  const unsubscribeRegistration = pi.events.on(TEXT_EDITOR_PLUGIN_REGISTER_EVENT, (request) => {
    if (!isTextEditorPluginRegistrationRequest(request)) {
      throw new Error("Invalid pi-agent-text-editor plugin registration request");
    }

    request.accept(core.registerPlugin(request.plugin));
  });
  pi.on("session_shutdown", unsubscribeRegistration);
  const unsubscribePostEdit = pi.events.on(TEXT_EDITOR_POST_EDIT_REGISTER_EVENT, (request) => {
    if (!isTextPostEditHandlerRegistrationRequest(request)) {
      throw new Error("Invalid pi-agent-text-editor post-edit handler registration request");
    }

    request.accept(core.registerPostEditHandler(request.registration));
  });
  pi.on("session_shutdown", unsubscribePostEdit);
  pi.events.emit(TEXT_EDITOR_CORE_READY_EVENT, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
  });

  await core.waitForPendingPlugins();
  return core;
}
