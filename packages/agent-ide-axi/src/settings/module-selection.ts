/** What the choice of modules must know about each of them. */
export interface SelectableModule {
  readonly id: string;
  readonly dependencies: readonly string[];
  /** False for a module that stays off until `enabled` lists it in extensions.json. */
  readonly defaultEnabled?: boolean;
}

/** Modules of version 1 that version 2 removed. The settings of a user can still enable them. */
const REMOVED_MODULES: ReadonlySet<string> = new Set([
  "editor.anchor.constant",
  "editor.anchor.exact",
  "editor.anchor.line-hash",
  "editor.stale-anchor",
  "ide.ast",
  "ide.changes",
  "ide.debugger",
  "ide.diagnostics",
  "read.filesystem.jq",
  "read.filesystem.pdf",
  "read.web.pdf",
  "search.core",
  "search.text",
]);

/** Selects the enabled modules. A module goes off with one that it depends on. */
export function selectModules<T extends SelectableModule>(
  modules: readonly T[],
  configuredDisabled: readonly string[],
  configuredEnabled: readonly string[] = [],
): { readonly enabled: readonly T[]; readonly disabled: ReadonlySet<string> } {
  const byId = new Map<string, SelectableModule>();

  for (const module of modules) {
    if (byId.has(module.id)) {
      throw new Error(`Duplicate Pi Agent IDE extension ID: ${module.id}`);
    }

    byId.set(module.id, module);
  }

  for (const module of modules) {
    for (const dependency of module.dependencies) {
      if (!byId.has(dependency)) {
        throw new Error(`Pi Agent IDE module ${module.id} has unknown dependency ${dependency}`);
      }
    }
  }

  const explicitDisabled = new Set<string>();

  for (const id of configuredDisabled) {
    if (byId.has(id)) {
      explicitDisabled.add(id);
    }
  }

  for (const id of configuredEnabled) {
    if (!byId.has(id) && !REMOVED_MODULES.has(id)) {
      throw new Error(`Unknown Pi Agent IDE extension ID in enabled: ${id}`);
    }
  }

  const forcedOn = collectForcedOn(byId, configuredEnabled, explicitDisabled);

  const disabled = new Set<string>();

  for (const module of modules) {
    if (
      (module.defaultEnabled === false && !forcedOn.has(module.id)) ||
      explicitDisabled.has(module.id)
    ) {
      disabled.add(module.id);
    }
  }

  let isChanged = true;

  while (isChanged) {
    isChanged = false;

    for (const module of modules) {
      if (disabled.has(module.id) || module.dependencies.every((id) => !disabled.has(id))) {
        continue;
      }

      disabled.add(module.id);
      isChanged = true;
    }
  }

  return {
    enabled: modules.filter((module) => !disabled.has(module.id)),
    disabled,
  };
}

/**
 * Collects the modules that the user enabled, with everything they depend on. A module that the
 * user disabled stays off.
 */
function collectForcedOn(
  byId: ReadonlyMap<string, SelectableModule>,
  configuredEnabled: readonly string[],
  explicitDisabled: ReadonlySet<string>,
): Set<string> {
  const forcedOn = new Set<string>();
  const pending = [...configuredEnabled];

  while (pending.length > 0) {
    const id = pending.pop() as string;

    if (forcedOn.has(id) || explicitDisabled.has(id)) {
      continue;
    }

    forcedOn.add(id);

    for (const dependency of byId.get(id)?.dependencies ?? []) {
      if (!forcedOn.has(dependency)) {
        pending.push(dependency);
      }
    }
  }

  return forcedOn;
}
