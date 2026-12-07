// Settings adapter for Herdr Settings (Pierdr settings service contract v1, docs/settings-service in the pierdr repository).
//
// Agent IDE keeps its options in `<agent dir>/pi-agent-ide/extensions.json` (Global) and
// `<project>/.pi/pi-agent-ide/extensions.json` (Project), and /agent-ide-settings edits the same files. The two scopes
// do not simply override each other:
//   - boolean flags (`flags`, plus the legacy `noAnimations` and `noPostProcessing`) and `preferences`: Project wins
//     per key, otherwise Global, otherwise the default;
//   - `preset`: the same, per file;
//   - modules: each file may list `disabled` and `enabled` ids, and the lists are merged. A module that either scope
//     disables stays off; `enabled` only turns on default-off modules; the preset and dependencies switch modules off.
// A module row therefore holds this scope's own choice (Use preset, Enabled, Disabled) and a `note` that says what
// the merge makes of it.
//
// The adapter runs as plain Node under the settings host, so it cannot import the extension's TypeScript. It reads
// `catalog.json`, which is generated from the registrations /agent-ide-settings uses and checked by a test. Options
// that other extensions register at run time (`registerAgentIdeSettings`) are not in the catalog: this page does not
// list them, but every write keeps them.
import { readFileSync } from "node:fs";
import path from "node:path";

const catalog = JSON.parse(readFileSync(new URL("./catalog.json", import.meta.url), "utf8"));

const SCOPES = ["global", "project"];
const LEGACY = {
  "pi-agent-ide-no-animations": "noAnimations",
  "pi-agent-ide-no-post-processing": "noPostProcessing",
};
const MODULE_CHOICES = [
  { value: "default", label: "Use preset" },
  { value: "enabled", label: "Enabled" },
  { value: "disabled", label: "Disabled" },
];
const MODULES = new Map(catalog.modules.map((module) => [module.id, module]));
const PRESETS = new Map(catalog.presets.map((preset) => [preset.value, preset]));
const SCOPE_NAME = { global: "Global", project: "Project" };

// ---------------------------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------------------------

/** Every row the page offers: `{ kind, schema, ... }`, keyed by row id. */
const ROWS = new Map();
const SECTIONS = [
  { id: "results", title: "Tool results", rows: [] },
  { id: "workspace", title: "Workspace tools", rows: [] },
  {
    id: "modules",
    title: "Built-in modules",
    advanced: true,
    rows: [],
    description:
      "A module that either scope disables stays off. Enabled only turns on modules that are off by default; a preset or a disabled dependency still switches a module off.",
  },
  { id: "flags", title: "Feature flags", advanced: true, rows: [] },
];
const sectionById = (id) => SECTIONS.find((candidate) => candidate.id === id);

function add(sectionId, descriptor) {
  ROWS.set(descriptor.schema.id, descriptor);
  sectionById(sectionId).rows.push(descriptor.schema);
}

for (const preference of catalog.preferences) {
  const sectionId = preference.group === "ui" ? "results" : "workspace";
  const base = {
    id: preference.id,
    label: preference.name,
    description: preference.description,
    scopes: SCOPES,
    reload: preference.reload,
  };
  const { control } = preference;
  let schema;
  if (control.type === "toggle")
    schema = { ...base, type: "boolean", default: preference.default === control.on };
  else if (control.type === "enum")
    schema = { ...base, type: "enum", choices: control.choices, default: preference.default };
  else if (control.type === "number")
    schema = {
      ...base,
      type: "number",
      min: control.min,
      step: 1,
      unit: control.unit,
      default: Number(preference.default),
    };
  else schema = { ...base, type: "string", default: preference.default };
  add(sectionId, { kind: "preference", preference, schema });
}
add("workspace", {
  kind: "preset",
  schema: {
    id: "preset",
    label: "Module preset",
    description:
      "Choose the built-in Agent IDE capability set. Explicit module choices below take priority, except that a preset's restrictions cannot be undone.",
    type: "enum",
    choices: catalog.presets.map(({ value, label }) => ({ value, label })),
    default: "full",
    scopes: SCOPES,
    reload: "reload",
  },
});
for (const module of catalog.modules) {
  add("modules", {
    kind: "module",
    module,
    schema: {
      id: `module.${module.id}`,
      label: module.name,
      description: module.description,
      type: "enum",
      choices: MODULE_CHOICES,
      default: "default",
      scopes: SCOPES,
      reload: "reload",
    },
  });
}
for (const flag of catalog.flags) {
  add(flag.group === "ui" ? "results" : "flags", {
    kind: "flag",
    flag,
    schema: {
      id: flag.id,
      label: flag.name,
      description: flag.description,
      type: "boolean",
      default: flag.default,
      scopes: SCOPES,
      reload: flag.reload,
    },
  });
}

const schema = {
  version: 1,
  extension: {
    id: "pi-agent-ide",
    title: "Agent IDE",
    description: "Configure tools, results and background processes.",
    storage: "pi-agent-ide/extensions.json",
  },
  scopes: SCOPES,
  sections: SECTIONS.filter((candidate) => candidate.rows.length > 0),
};

// ---------------------------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------------------------

const fail = (ctx, code, message, details) => {
  throw new ctx.SettingsError(code, message, details);
};

function storeFor(ctx, scope) {
  if (typeof ctx.JsonStore !== "function")
    fail(ctx, "ADAPTER_INCOMPATIBLE", "The settings host is too old for this adapter.");
  const file =
    scope === "global"
      ? path.join(ctx.agentDir, "pi-agent-ide", "extensions.json")
      : path.join(ctx.projectRoot, ".pi", "pi-agent-ide", "extensions.json");
  return new ctx.JsonStore(file);
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** The same checks as Agent IDE's own reader (`readConfigExtensionIds`): a file it would refuse is never edited. */
function parse(ctx, object, scope) {
  const bad = (what) =>
    fail(
      ctx,
      "STORE_INVALID",
      `Agent IDE cannot use its ${scope} settings file: ${what}. Nothing was changed.`,
    );
  const ids = (field) => {
    const value = object[field];
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id.length === 0))
      bad(`${field} must be a list of module ids`);
    if (new Set(value).size !== value.length) bad(`${field} must not repeat a module id`);
    return value;
  };
  const record = (field, accepts, what) => {
    const value = object[field];
    if (value === undefined) return {};
    if (!isRecord(value)) bad(`${field} must be an object`);
    for (const [id, entry] of Object.entries(value))
      if (!accepts(entry)) bad(`${field} entry ${id} must be ${what}`);
    return value;
  };
  const flag = (field) => {
    if (object[field] !== undefined && typeof object[field] !== "boolean")
      bad(`${field} must be true or false`);
    return object[field];
  };
  if (object.preset !== undefined && !PRESETS.has(object.preset))
    bad("preset is not a known preset");
  return {
    disabled: ids("disabled"),
    enabled: ids("enabled"),
    flags: record("flags", (entry) => typeof entry === "boolean", "true or false"),
    preferences: record(
      "preferences",
      (entry) => typeof entry === "string" && entry.length > 0,
      "a non-empty string",
    ),
    preset: object.preset,
    noAnimations: flag("noAnimations"),
    noPostProcessing: flag("noPostProcessing"),
  };
}

const EMPTY = {
  disabled: [],
  enabled: [],
  flags: {},
  preferences: {},
  preset: undefined,
  noAnimations: undefined,
  noPostProcessing: undefined,
};

/** Both scopes, parsed, and the revision of `scope`. */
async function load(ctx, scope) {
  const configs = {};
  let revision;
  for (const name of SCOPES) {
    if (name === "project" && !ctx.projectRoot) {
      configs.project = EMPTY;
      continue;
    }
    const read = await storeFor(ctx, name).read();
    configs[name] = parse(ctx, read.object, name);
    if (name === scope) revision = read.revision;
  }
  return { configs, revision };
}

// ---------------------------------------------------------------------------------------------------------------
// Resolution, as Agent IDE's own readers do it
// ---------------------------------------------------------------------------------------------------------------

/** A flag's value in one scope's file: `flags` wins over the legacy top-level boolean. */
function ownFlag(config, id) {
  if (Object.hasOwn(config.flags, id)) return { value: config.flags[id], legacy: false };
  const legacy = LEGACY[id];
  if (legacy && typeof config[legacy] === "boolean") return { value: config[legacy], legacy: true };
  return undefined;
}

const ownPreference = (config, id) =>
  Object.hasOwn(config.preferences, id) ? { value: config.preferences[id] } : undefined;
const ownPreset = (config) => (config.preset === undefined ? undefined : { value: config.preset });
const ownerOf = (row) =>
  row.kind === "flag"
    ? (config) => ownFlag(config, row.flag.id)
    : row.kind === "preset"
      ? ownPreset
      : (config) => ownPreference(config, row.preference.id);

/** `own(config)` in this scope, else, for Project, the Global value, else the fallback. */
function resolve(own, configs, scope, fallback) {
  const mine = own(configs[scope]);
  const found = mine ?? (scope === "project" ? own(configs.global) : undefined);
  return {
    value: found ? found.value : fallback,
    origin: found ? (found.legacy ? "legacy" : mine ? scope : "global") : "default",
    overridden: mine !== undefined,
  };
}

/** What Pi uses in a project: Project over Global over the default (the same in either scope's view). */
function inEffect(own, configs, fallback) {
  const found = own(configs.project) ?? own(configs.global);
  return found ? found.value : fallback;
}

/** Port of Agent IDE's `selectBuiltinExtensions` plus `disabledByPreset`, keeping the reason a module is off. */
export function selectModules(configs) {
  const preset = configs.project.preset ?? configs.global.preset ?? "full";
  const byPreset = new Set(PRESETS.get(preset)?.disabled ?? []);
  const known = (ids) => ids.filter((id) => MODULES.has(id));
  const disabledIn = (id) =>
    SCOPES.filter((scope) => configs[scope].disabled.includes(id)).map(
      (scope) => SCOPE_NAME[scope],
    );
  const explicit = new Set([
    ...byPreset,
    ...known(configs.project.disabled),
    ...known(configs.global.disabled),
  ]);
  const forcedOn = new Set();
  const pending = known([...configs.project.enabled, ...configs.global.enabled]);
  while (pending.length > 0) {
    const id = pending.pop();
    if (forcedOn.has(id) || explicit.has(id)) continue;
    forcedOn.add(id);
    for (const dependency of MODULES.get(id).dependencies)
      if (!forcedOn.has(dependency)) pending.push(dependency);
  }
  const off = new Map();
  for (const module of catalog.modules) {
    const scopes = disabledIn(module.id);
    if (scopes.length > 0) off.set(module.id, { kind: "disabled", scopes });
    else if (explicit.has(module.id))
      off.set(module.id, { kind: "preset", preset: PRESETS.get(preset)?.label ?? preset });
    else if (!module.defaultEnabled && !forcedOn.has(module.id))
      off.set(module.id, { kind: "default" });
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const module of catalog.modules) {
      if (off.has(module.id)) continue;
      const dependency = module.dependencies.find((id) => off.has(id));
      if (dependency === undefined) continue;
      off.set(module.id, { kind: "dependency", dependency: MODULES.get(dependency).name });
      changed = true;
    }
  }
  return off;
}

function describeOff(reason) {
  if (!reason) return "Effective: on.";
  switch (reason.kind) {
    case "disabled": {
      return `Effective: off. Disabled in ${reason.scopes.join(" and ")}.`;
    }
    case "preset": {
      return `Effective: off. Turned off by the ${reason.preset} preset.`;
    }
    case "default": {
      return "Effective: off. Off by default; choose Enabled to turn it on.";
    }
    default: {
      return `Effective: off. It needs ${reason.dependency}, which is off.`;
    }
  }
}

const moduleChoice = (config, id) =>
  config.disabled.includes(id) ? "disabled" : config.enabled.includes(id) ? "enabled" : "default";

/** The page value of a saved preference; `undefined` for a saved value Agent IDE would reject. */
function preferenceValue(row, saved) {
  const { control } = row.preference;
  if (control.type === "toggle")
    return saved === control.on ? true : saved === control.off ? false : undefined;
  if (control.type === "enum")
    return control.choices.some((choice) => choice.value === saved) ? saved : undefined;
  if (control.type === "number") {
    const number = Number(saved);
    return Number.isFinite(number) && number > 0 ? number : undefined;
  }
  return saved;
}

const showValue = (row, value) => {
  if (row.schema.type === "boolean") return value ? "on" : "off";
  if (row.schema.type === "enum")
    return row.schema.choices.find((choice) => choice.value === value)?.label ?? String(value);
  return String(value);
};

function readRow(row, configs, scope, selection) {
  if (row.kind === "module") {
    const choice = moduleChoice(configs[scope], row.module.id);
    return {
      value: choice,
      origin: choice === "default" ? "default" : scope,
      overridden: choice !== "default",
      note: describeOff(selection.get(row.module.id)),
    };
  }
  const own = ownerOf(row);
  const found = resolve(own, configs, scope, undefined);
  const notes = [];
  let value = row.schema.default;
  if (found.value !== undefined) {
    // A preset or a flag is validated when the file is parsed; a preference is checked against its row here.
    const shown = row.kind === "preference" ? preferenceValue(row, found.value) : found.value;
    if (shown === undefined)
      notes.push("The saved value is not valid, so the default is used. Reset it to clear it.");
    else value = shown;
  }
  const project = scope === "global" ? own(configs.project) : undefined;
  if (project && project.value !== found.value) {
    const shown =
      row.kind === "preference"
        ? (preferenceValue(row, project.value) ?? project.value)
        : project.value;
    notes.push(`This project overrides it: ${showValue(row, shown)}.`);
  }
  return {
    value,
    origin: found.origin,
    overridden: found.overridden,
    ...(notes.length ? { note: notes.join(" ") } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------------------------

/**
 * Apply one row to the file's object the way /agent-ide-settings saves it (`saveModuleChoices`): the lists are always
 * written, a changed flag drops its legacy boolean, unknown fields and other extensions' settings stay. `value`
 * `undefined` removes this scope's own value (the row falls back to the other scope or the default).
 */
function applyRow(ctx, object, row, value, scope) {
  const config = parse(ctx, object, scope);
  object.disabled = [...config.disabled];
  object.enabled = [...config.enabled];
  switch (row.kind) {
    case "flag": {
      const flags = { ...config.flags };
      if (value === undefined) delete flags[row.flag.id];
      else flags[row.flag.id] = value;
      if (LEGACY[row.flag.id]) delete object[LEGACY[row.flag.id]];
      object.flags = flags;
      break;
    }
    case "preset": {
      if (value === undefined) delete object.preset;
      else object.preset = value;
      break;
    }
    case "module": {
      const disabled = new Set(config.disabled);
      const enabled = new Set(config.enabled);
      disabled.delete(row.module.id);
      enabled.delete(row.module.id);
      if (value === "disabled") disabled.add(row.module.id);
      if (value === "enabled") enabled.add(row.module.id);
      object.disabled = [...disabled];
      object.enabled = [...enabled];
      break;
    }
    default: {
      const preferences = { ...config.preferences };
      const { control } = row.preference;
      const stored =
        value === undefined || value === ""
          ? undefined
          : control.type === "toggle"
            ? value
              ? control.on
              : control.off
            : String(value);
      if (stored === undefined) delete preferences[row.preference.id];
      else preferences[row.preference.id] = stored;
      object.preferences = preferences;
    }
  }
}

const sameKeys = (left, right) =>
  left.size === right.size && [...left.keys()].every((id) => right.has(id));

/** Whether a write changes something only a reload applies: the effective value, not the written one. */
function reloadAfter(rows, before, after) {
  for (const row of rows) {
    if (row.schema.reload === "live") continue;
    if (row.kind === "module" || row.kind === "preset") {
      if (!sameKeys(selectModules(before), selectModules(after))) return "reload";
    } else {
      const own = ownerOf(row);
      const fallback = row.kind === "flag" ? row.flag.default : undefined;
      if (inEffect(own, before, fallback) !== inEffect(own, after, fallback)) return "reload";
    }
  }
  return "live";
}

async function write(ctx, scope, expectedRevision, rows, value) {
  const other = scope === "global" ? "project" : "global";
  const otherConfig = (await load(ctx, scope)).configs[other];
  let before;
  let after;
  const { revision } = await storeFor(ctx, scope).update(expectedRevision, (object) => {
    before = parse(ctx, object, scope);
    for (const row of rows) applyRow(ctx, object, row, value, scope);
    after = parse(ctx, object, scope);
  });
  const pair = (config) =>
    scope === "global"
      ? { global: config, project: otherConfig }
      : { global: otherConfig, project: config };
  return { revision, reload: reloadAfter(rows, pair(before), pair(after)) };
}

export const adapter = {
  contract: 1,
  schema: () => schema,

  async read(ctx, scope) {
    const { configs, revision } = await load(ctx, scope);
    const selection = selectModules(configs);
    const values = {};
    for (const [id, row] of ROWS) values[id] = readRow(row, configs, scope, selection);
    return { revision, values };
  },

  set: (ctx, { rowId, scope, value, expectedRevision }) =>
    write(ctx, scope, expectedRevision, [ROWS.get(rowId)], value),

  reset: (ctx, { rowId, scope, expectedRevision }) =>
    write(ctx, scope, expectedRevision, [ROWS.get(rowId)], undefined),

  resetSection: (ctx, { sectionId, scope, expectedRevision }) =>
    write(
      ctx,
      scope,
      expectedRevision,
      sectionById(sectionId).rows.map((row) => ROWS.get(row.id)),
      undefined,
    ),
};

export default adapter;
