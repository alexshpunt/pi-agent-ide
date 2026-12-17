import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolvePiAgentIdeExtensionsConfigPaths } from "#src/composite/extensions-config.ts";
import { readSshTargets, resolveSshConfigPaths } from "./config.ts";
import { registerSshResources } from "./registration.ts";
import { editorSshRegistry } from "./editor-registry.ts";
import type { BuiltinExtensionContext } from "#src/composite/selection.ts";

/** Load explicitly configured SSH sources without opening startup connections. */
export default async function registerSshModule(
  pi: ExtensionAPI,
  context?: BuiltinExtensionContext,
): Promise<void> {
  const targets = await readSshTargets(
    resolveSshConfigPaths(resolvePiAgentIdeExtensionsConfigPaths()),
  );
  await registerSshResources(pi, targets, editorSshRegistry(context, targets));
}
