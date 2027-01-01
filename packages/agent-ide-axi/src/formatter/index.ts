import { connectDoctorPlugin } from "pi-agent-doctor/api/connect-plugin";
import { connectIdePlugin } from "#src/api/connect-plugin.ts";
import { IDE_API_VERSION, IDE_PROTOCOL, type IdePlugin } from "#src/api/plugin-protocol.ts";

import { formatterDoctorPlugin } from "./doctor-plugin.ts";
import { createFormatter, type FormatterRuntime } from "./formatter.ts";
export { FormatterCommandRegistry } from "./registry.ts";
export { FORMATTER_RECIPES } from "./catalog.ts";
export type { FormatterRuntime } from "./formatter.ts";

import type { Host } from "agent-ide-host";
import type { IdeTool } from "#src/api/toolchain.ts";

export default async function registerFormatter(host: Host): Promise<void> {
  await registerFormatterWithOwner(host);
}

/** Register ordinary formatter hooks with optional owner project and execution callbacks. */
export async function registerFormatterWithOwner(
  host: Host,
  runtime?: FormatterRuntime,
): Promise<void> {
  const selected = createFormatter(runtime);
  const formatter = {
    kind: "formatter",
    name: "pi-agent-ide-formatter",
    priority: 200,
    extensions: ["*"],
    detect: () => Promise.resolve(true),
    async format(input, context) {
      return selected.format(input, context);
    },
  } satisfies IdeTool;
  const plugin = {
    protocol: IDE_PROTOCOL,
    apiVersion: IDE_API_VERSION,
    id: "formatter",
    setup(api): void {
      api.addTool(formatter);
    },
  } satisfies IdePlugin;

  await Promise.all([
    connectIdePlugin(host, plugin),
    connectDoctorPlugin(host, formatterDoctorPlugin),
  ]);
}
