import type { BuiltinExtensionContext } from "#src/composite/selection.ts";
import { SshBackendRegistry } from "agent-ide-axi/backend/registry";
import type { SshTarget } from "agent-ide-axi/backend/ssh";

// A composite's text editor and formatter use the same target-owned worker. The context is
// unique to a module registration, so a reload cannot inherit the previous session's worker.
const registries = new WeakMap<BuiltinExtensionContext, Map<string, SshBackendRegistry>>();

export function editorSshRegistry(
  context: BuiltinExtensionContext | undefined,
  targets: readonly SshTarget[],
): SshBackendRegistry {
  if (!context) return new SshBackendRegistry(targets, { directFileWorker: true });
  let byConfig = registries.get(context);
  if (!byConfig) {
    byConfig = new Map();
    registries.set(context, byConfig);
  }
  const key = JSON.stringify(targets);
  let registry = byConfig.get(key);
  if (!registry) {
    registry = new SshBackendRegistry(targets, { directFileWorker: true });
    byConfig.set(key, registry);
  }
  return registry;
}
