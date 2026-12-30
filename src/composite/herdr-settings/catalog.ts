import { AGENT_IDE_FLAGS, AGENT_IDE_SETTING_FLAGS } from "#src/composite/agent-ide-flags.ts";
import { BUILTIN_EXTENSIONS } from "#src/composite/builtin-extensions.ts";
import { AGENT_IDE_PREFERENCES, type AgentIdePreference } from "#src/composite/preferences.ts";
import { AGENT_IDE_PRESET_OPTIONS, disabledByPreset } from "agent-ide-axi/settings/presets";
import { flagRequiresReload, preferenceRequiresReload } from "#src/composite/reload-required.ts";

/**
 * What Herdr Settings shows for Agent IDE, taken from the registrations that /agent-ide-settings uses. The settings
 * adapter (adapter.mjs) runs as plain Node outside Pi and cannot import this code, so it reads the generated
 * catalog.json instead. A test keeps the file equal to what this module builds.
 */
export interface HerdrCatalog {
  readonly flags: readonly {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly default: boolean;
    readonly group: "features" | "ui";
    readonly reload: "live" | "reload";
  }[];
  readonly preferences: readonly {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly default: string;
    readonly group: "features" | "ui";
    readonly reload: "live" | "reload";
    readonly control:
      | { readonly type: "enum"; readonly choices: readonly { value: string; label: string }[] }
      /** A two-state choice stored as the words `on` and `off`: a toggle, not a segmented control. */
      | { readonly type: "toggle"; readonly on: string; readonly off: string }
      | { readonly type: "number"; readonly min: number; readonly unit: string }
      | { readonly type: "string" };
  }[];
  readonly modules: readonly {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly dependencies: readonly string[];
    readonly defaultEnabled: boolean;
  }[];
  readonly presets: readonly {
    readonly value: string;
    readonly label: string;
    readonly description: string;
    /** Module IDs this preset turns off before explicit choices apply. */
    readonly disabled: readonly string[];
  }[];
}

/** Text preferences that hold a number: the stored value stays a string, as the reader requires. */
const NUMBER_PREFERENCES: Readonly<Record<string, { min: number; unit: string }>> = {
  "lsp.idle-timeout": { min: 0.1, unit: "min" },
};

function control(preference: AgentIdePreference): HerdrCatalog["preferences"][number]["control"] {
  if (preference.kind === "choice") {
    const values = preference.values.map(({ value }) => value).sort();
    if (values.length === 2 && values[0] === "off" && values[1] === "on")
      return { type: "toggle", on: "on", off: "off" };
    return {
      type: "enum",
      choices: preference.values.map(({ value, label }) => ({ value, label })),
    };
  }
  const number = NUMBER_PREFERENCES[preference.id];
  return number ? { type: "number", ...number } : { type: "string" };
}

export function buildHerdrCatalog(): HerdrCatalog {
  return {
    flags: [...AGENT_IDE_FLAGS, ...AGENT_IDE_SETTING_FLAGS].map((flag) => ({
      id: flag.id,
      name: flag.name,
      description: flag.description,
      default: flag.default,
      group: flag.group ?? "features",
      reload: flagRequiresReload(flag.id) ? "reload" : "live",
    })),
    preferences: AGENT_IDE_PREFERENCES.map((preference) => ({
      id: preference.id,
      name: preference.name,
      description: preference.description,
      default: preference.default,
      group: preference.group,
      reload: preferenceRequiresReload(preference.id) ? "reload" : "live",
      control: control(preference),
    })),
    modules: BUILTIN_EXTENSIONS.map((module) => ({
      id: module.id,
      name: module.name ?? module.id,
      description: module.description ?? "",
      dependencies: module.dependencies,
      defaultEnabled: module.defaultEnabled !== false,
    })),
    presets: AGENT_IDE_PRESET_OPTIONS.map((preset) => ({
      value: preset.value,
      label: preset.label,
      description: preset.description,
      disabled: disabledByPreset(BUILTIN_EXTENSIONS, preset.value),
    })),
  };
}
