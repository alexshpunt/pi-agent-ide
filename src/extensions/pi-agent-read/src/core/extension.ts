import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  FILE_TEXT_READ_EVENT,
  type FileTextRead,
  fileTextDigest,
  fileTextKeys,
} from "pi-agent-resource";
import {
  ToolCallInterceptionRenderStore,
  withToolCallInterceptionRendering,
} from "pi-agent-tool-call-interception";

import {
  isReadPluginRegistrationRequest,
  READ_API_VERSION,
  READ_CORE_READY_EVENT,
  READ_PLUGIN_REGISTER_EVENT,
  READ_PROTOCOL,
} from "#src/api/read-plugin.ts";
import { createReadPlugins } from "./plugins.ts";
import { createReadTool } from "./read-tool.ts";

export default async function registerReadCore(pi: ExtensionAPI): Promise<void> {
  const plugins = createReadPlugins();
  const tool = createReadTool(plugins, async (source, stored, cwd) => {
    const keys = await fileTextKeys(source, cwd);
    if (keys.length === 0) return;
    pi.events.emit(FILE_TEXT_READ_EVENT, {
      keys,
      digest: fileTextDigest(stored),
    } satisfies FileTextRead);
  });

  const unsubscribe = pi.events.on(READ_PLUGIN_REGISTER_EVENT, (request) => {
    if (!isReadPluginRegistrationRequest(request))
      throw new Error("Invalid pi-agent-read plugin registration request");
    request.accept(plugins.register(request.plugin));
  });
  pi.on("session_shutdown", unsubscribe);

  const definition = withToolCallInterceptionRendering(tool, new ToolCallInterceptionRenderStore());
  pi.registerTool(definition);
  pi.on("before_agent_start", async () => {
    await plugins.waitForPending();
    // Pi copies the description when it registers a tool, and plugins add addresses to it.
    if (pi.getActiveTools().includes("read")) pi.registerTool(definition);
  });
  pi.events.emit(READ_CORE_READY_EVENT, { protocol: READ_PROTOCOL, apiVersion: READ_API_VERSION });
  await plugins.waitForPending();
}
