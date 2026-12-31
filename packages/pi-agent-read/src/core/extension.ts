import type { Host } from "agent-ide-host";
import {
  FILE_TEXT_READ_EVENT,
  type FileTextRead,
  fileTextDigest,
  fileTextKeys,
} from "pi-agent-resource";

import {
  isReadPluginRegistrationRequest,
  READ_API_VERSION,
  READ_CORE_READY_EVENT,
  READ_PLUGIN_REGISTER_EVENT,
  READ_PROTOCOL,
} from "#src/api/read-plugin.ts";
import { createReadPlugins } from "./plugins.ts";
import { createReadTool } from "./read-tool.ts";

export type { ReadDetails, ReadRequest } from "./read-tool.ts";

export default async function registerReadCore(host: Host): Promise<void> {
  const plugins = createReadPlugins();
  const tool = createReadTool(plugins, async (source, stored, cwd) => {
    const keys = await fileTextKeys(source, cwd);
    if (keys.length === 0) return;
    host.events.emit(FILE_TEXT_READ_EVENT, {
      keys,
      digest: fileTextDigest(stored),
    } satisfies FileTextRead);
  });

  const unsubscribe = host.events.on(READ_PLUGIN_REGISTER_EVENT, (request) => {
    if (!isReadPluginRegistrationRequest(request))
      throw new Error("Invalid pi-agent-read plugin registration request");
    request.accept(plugins.register(request.plugin));
  });
  host.on("session_shutdown", unsubscribe);

  host.registerTool(tool);
  host.on("before_agent_start", async () => {
    await plugins.waitForPending();
    // Pi copies the description when it registers a tool, and plugins add addresses to it.
    if (host.getAllTools().some(({ name, exposure }) => name === "read" && exposure !== "hidden"))
      host.registerTool(tool);
  });
  host.events.emit(READ_CORE_READY_EVENT, {
    protocol: READ_PROTOCOL,
    apiVersion: READ_API_VERSION,
  });
  await plugins.waitForPending();
}
