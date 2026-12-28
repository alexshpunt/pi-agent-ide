import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { CODEMODE, isIdeTool, throughCodemode } from "#src/composite/codemode-only.ts";

function hiddenTool<
  T extends Pick<ToolDefinition, "description" | "promptGuidelines" | "parameters">,
>(definition: T) {
  return {
    ...definition,
    get description() {
      return definition.description;
    },
    get promptGuidelines() {
      return definition.promptGuidelines;
    },
    get parameters() {
      return definition.parameters;
    },
    exposure: "hidden" as const,
  };
}

interface ToolAvailability {
  hide(): void;
  restore(): void;
}

type AvailabilityApi = Pick<
  ExtensionAPI,
  "registerTool" | "getSettings" | "getAllTools" | "getActiveTools" | "setActiveTools"
>;

function resolveToolSelection(entries: readonly string[]) {
  const excluded = new Set<string>();
  const requested = new Set<string>();
  for (const entry of entries) {
    if (entry.startsWith("-")) {
      excluded.add(entry.slice(1));
      requested.delete(entry.slice(1));
    } else {
      const name = entry.startsWith("+") ? entry.slice(1) : entry;
      excluded.delete(name);
      requested.add(name);
    }
  }
  return { excluded, requested };
}

/** Keep explicit settings exclusions out of every native IDE execution path. */
export function createIdeToolAvailability<TApi extends AvailabilityApi>(
  pi: TApi,
  loadCodemode: () => void,
) {
  const definitions = new Map<string, ToolAvailability>();
  const hidden = new Set<string>();
  let loadedCodemode = false;
  const registerTool: ExtensionAPI["registerTool"] = (registered) => {
    const ideTool = isIdeTool(registered);
    const definition = ideTool ? throughCodemode(registered) : registered;
    const capabilityLoader = definition.name.startsWith("ide_capability_");
    if (ideTool || capabilityLoader) {
      definitions.set(definition.name, {
        hide: () => pi.registerTool(hiddenTool(definition)),
        restore: () => pi.registerTool(definition),
      });
    }
    // Capability loaders register after startup; enforce their settings before exposing them.
    if (capabilityLoader) {
      if (resolveToolSelection(pi.getSettings().defaultTools ?? []).excluded.has(definition.name))
        hidden.add(definition.name);
      else hidden.delete(definition.name);
    }
    if (hidden.has(definition.name)) definitions.get(definition.name)?.hide();
    else pi.registerTool(definition);
  };

  return {
    api: { ...pi, registerTool },
    /**
     * Enforce exclusions. At session startup, also activate Codemode, through which the model uses
     * the IDE tools, or tool_search when there is no Codemode, and activate configured or restored
     * tools unless the host already owns that loadout (`hostLoadout`).
     */
    reconcile(
      activateDefaults = false,
      restoredTools: readonly string[] = [],
      hostLoadout = false,
    ): void {
      const { excluded, requested } = resolveToolSelection(pi.getSettings().defaultTools ?? []);
      for (const [name, definition] of definitions) {
        if (excluded.has(name) === hidden.has(name)) continue;
        if (excluded.has(name)) {
          definition.hide();
          hidden.add(name);
        } else {
          definition.restore();
          hidden.delete(name);
        }
      }
      if (activateDefaults && !loadedCodemode && !excluded.has(CODEMODE)) {
        // Pi started with `--no-extensions` has no Codemode, and the IDE tools are functions for it.
        loadedCodemode = true;
        if (!pi.getAllTools().some(({ name }) => name === CODEMODE)) loadCodemode();
      }
      // The host registry already applies CLI allowlists and exclusions. Never
      // activate a tool absent from it, or infer deferred availability from active tools.
      const available = pi.getAllTools().filter((tool) => tool.exposure !== "hidden");
      const active = new Set(pi.getActiveTools());
      for (const tool of available) {
        if (
          activateDefaults &&
          !hostLoadout &&
          definitions.has(tool.name) &&
          (requested.has(tool.name) ||
            (tool.exposure === "deferred" && restoredTools.includes(tool.name)))
        )
          active.add(tool.name);
      }
      const codemode = !excluded.has(CODEMODE) && available.some((tool) => tool.name === CODEMODE);
      if (activateDefaults && codemode) active.add(CODEMODE);
      if (
        activateDefaults &&
        !codemode &&
        !excluded.has("tool_search") &&
        available.some((tool) => tool.name === "tool_search") &&
        available.some((tool) => definitions.has(tool.name) && tool.exposure === "deferred")
      )
        active.add("tool_search");
      const previous = pi.getActiveTools();
      // Pi activates its own `edit` by name. Ours is a function for scripts: a direct call of it
      // can only fail, and Codemode reaches it without activation.
      const scriptOnly = new Set(
        available
          .filter(({ name, exposure }) => exposure === "codemode" && definitions.has(name))
          .map(({ name }) => name),
      );
      const next = [...active].filter((name) => !hidden.has(name) && !scriptOnly.has(name));
      if (next.length !== previous.length || next.some((name) => !previous.includes(name)))
        pi.setActiveTools(next);
    },
  };
}
