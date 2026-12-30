import type { Host } from "agent-ide-host";
import { resolvePiAgentIdeExtensionsConfigPaths } from "#src/settings/extensions-config.ts";
import { readSshTargets, resolveSshConfigPaths } from "./config.ts";
import { registerSshResources } from "./registration.ts";
import { editorSshRegistry } from "./editor-registry.ts";
import type { ModuleContext } from "#src/module-context.ts";

/** Load explicitly configured SSH sources without opening startup connections. */
export default async function registerSshModule(
  host: Host,
  context?: ModuleContext,
): Promise<void> {
  const targets = await readSshTargets(
    resolveSshConfigPaths(resolvePiAgentIdeExtensionsConfigPaths()),
  );
  await registerSshResources(host, targets, editorSshRegistry(context, targets));
}
