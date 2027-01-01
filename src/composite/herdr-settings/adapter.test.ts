import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { BUILTIN_EXTENSIONS } from "#src/composite/builtin-extensions.ts";
import { withConfigLock, writeConfigAtomically } from "#src/composite/config-write.ts";
import { readPiAgentIdeExtensionsConfig } from "agent-ide-axi/settings/extensions-config";
import { saveModuleChoices, type ModuleChoice } from "#src/composite/module-settings-store.ts";
import { AGENT_IDE_PREFERENCES } from "#src/composite/preferences.ts";
import { AGENT_IDE_PRESET_OPTIONS, disabledByPreset } from "agent-ide-axi/settings/presets";
import { selectBuiltinExtensions } from "#src/composite/selection.ts";
import { buildHerdrCatalog } from "./catalog.ts";
import { adapter, selectModules } from "./adapter.mjs";

// The settings host gives an adapter its own JsonStore and SettingsError. This store keeps the same contract (a
// content revision, a compare under the shared lock, an atomic replace) on top of the extension's own writer.
class SettingsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}
const revisionOf = (text: string) =>
  `r1:${createHash("sha256").update(text).digest("hex").slice(0, 24)}`;
class JsonStore {
  constructor(readonly file: string) {}
  async read() {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch {
      return { exists: false, object: {} as Record<string, unknown>, revision: revisionOf("") };
    }
    let object: unknown;
    try {
      object = JSON.parse(text);
    } catch {
      throw new SettingsError("STORE_INVALID", "not json");
    }
    return { exists: true, object: object as Record<string, unknown>, revision: revisionOf(text) };
  }
  async update(expected: string, mutate: (object: Record<string, unknown>) => void) {
    return withConfigLock(this.file, async () => {
      const current = await this.read();
      if (current.revision !== expected) throw new SettingsError("STALE_REVISION", "stale");
      const next = structuredClone(current.object);
      mutate(next);
      const text = `${JSON.stringify(next, null, 2)}\n`;
      await writeConfigAtomically(this.file, text);
      return { revision: revisionOf(text), object: next };
    });
  }
}

type Config = Record<string, unknown>;
interface Fixture {
  readonly agentDir: string;
  readonly projectRoot: string;
  readonly globalPath: string;
  readonly projectPath: string;
  readonly ctx: Record<string, unknown>;
  write(scope: "global" | "project", config: Config): Promise<void>;
  json(scope: "global" | "project"): Promise<Config | undefined>;
}

async function fixture(options: { project?: boolean } = {}): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), "ide-herdr-settings-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const projectRoot = path.join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  const globalPath = path.join(agentDir, "pi-agent-ide", "extensions.json");
  const projectPath = path.join(projectRoot, ".pi", "pi-agent-ide", "extensions.json");
  const hasProject = options.project !== false;
  return {
    agentDir,
    projectRoot,
    globalPath,
    projectPath,
    ctx: {
      agentDir,
      ...(hasProject ? { projectRoot } : {}),
      projectTrusted: hasProject,
      JsonStore,
      SettingsError,
    },
    async write(scope, config) {
      const file = scope === "global" ? globalPath : projectPath;
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(config));
    },
    async json(scope) {
      try {
        return JSON.parse(
          await readFile(scope === "global" ? globalPath : projectPath, "utf8"),
        ) as Config;
      } catch {
        return undefined;
      }
    },
  };
}

type Scope = "global" | "project";
interface Read {
  readonly revision: string;
  readonly values: Record<
    string,
    { value: unknown; origin: string; overridden: boolean; note?: string }
  >;
}
async function read(f: Fixture, scope: Scope): Promise<Read> {
  return adapter.read(f.ctx, scope);
}
async function set(f: Fixture, scope: Scope, rowId: string, value: unknown) {
  const { revision } = await read(f, scope);
  return adapter.set(f.ctx, { rowId, scope, value, expectedRevision: revision });
}
async function reset(f: Fixture, scope: Scope, rowId: string) {
  const { revision } = await read(f, scope);
  return adapter.reset(f.ctx, { rowId, scope, expectedRevision: revision });
}

test("the generated catalog is current", async () => {
  const file = path.join(import.meta.dirname, "catalog.json");
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(
    JSON.parse(JSON.stringify(buildHerdrCatalog())),
  );
});

test("every registered option and module has exactly one valid row", () => {
  const schema = adapter.schema();
  const rows = schema.sections.flatMap((section: { rows: { id: string }[] }) => section.rows);
  const ids = rows.map((row: { id: string }) => row.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) expect(id).toMatch(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/);
  const catalog = buildHerdrCatalog();
  const expected = [
    ...catalog.flags.map((flag) => flag.id),
    ...catalog.preferences.map((preference) => preference.id),
    ...catalog.modules.map((module) => `module.${module.id}`),
    "preset",
  ];
  expect([...ids].sort()).toEqual([...expected].sort());
  expect(catalog.modules.map((module) => module.id)).toEqual(
    BUILTIN_EXTENSIONS.map((module) => module.id),
  );
  expect(schema.scopes).toEqual(["global", "project"]);
});
test("a two-state option is a boolean row that still stores the words on and off", async () => {
  type Row = { id: string; type: string; choices?: { value: string }[]; default: unknown };
  const rows: Row[] = adapter.schema().sections.flatMap((section: { rows: Row[] }) => section.rows);
  for (const row of rows) {
    const values = (row.choices ?? []).map((choice) => choice.value).sort();
    expect(row.type === "enum" && values.join() === "off,on", `${row.id} is an on/off enum`).toBe(
      false,
    );
  }
  expect(rows.find((row) => row.id === "ui.codemode")).toMatchObject({
    type: "boolean",
    default: false,
  });
  const f = await fixture();
  await f.write("global", { preferences: { "ui.codemode": "on" } });
  expect((await read(f, "global")).values["ui.codemode"]).toMatchObject({
    value: true,
    origin: "global",
    overridden: true,
  });
  await f.write("project", { preferences: { "ui.codemode": "off" } });
  expect((await read(f, "global")).values["ui.codemode"]?.note).toContain("overrides it: off");
});

test("a module's effective state matches Agent IDE's own selection for every combination", () => {
  const configOf = (disabled: string[], enabled: string[], preset?: string) => ({
    disabled,
    enabled,
    flags: {},
    preferences: {},
    preset,
  });
  const presets = [undefined, ...AGENT_IDE_PRESET_OPTIONS.map((item) => item.value)];
  const lists = [[], ["ide.lsp"], ["read.core"], ["search.core", "ide.processes"], ["editor.core"]];
  const enabledLists = [[], ["ide.lsp"], ["search.semantic"], ["ide.terminal", "read.ssh"]];
  let cases = 0;
  for (const globalPreset of presets)
    for (const projectPreset of presets)
      for (const globalDisabled of lists)
        for (const projectDisabled of lists)
          for (const enabled of enabledLists) {
            const global = configOf(globalDisabled, enabled, globalPreset);
            const project = configOf(projectDisabled, [], projectPreset);
            const preset = projectPreset ?? globalPreset ?? "full";
            const actual = selectModules({ global, project });
            const expected = selectBuiltinExtensions(
              BUILTIN_EXTENSIONS,
              [
                ...disabledByPreset(BUILTIN_EXTENSIONS, preset),
                ...projectDisabled,
                ...globalDisabled,
              ],
              enabled,
            ).disabled;
            expect([...actual.keys()].sort()).toEqual([...expected].sort());
            cases += 1;
          }
  expect(cases).toBeGreaterThan(500);
});

test("saving a row writes the file exactly as /agent-ide-settings does", async () => {
  type Step = {
    row: string;
    value: unknown;
    choices?: [string, ModuleChoice][];
    flags?: [string, boolean | undefined][];
    preferences?: [string, string | undefined][];
    preset?: "full" | "text-editor" | null;
  };
  const steps: Step[] = [
    { row: "pi-agent-ide-yolo", value: true, flags: [["pi-agent-ide-yolo", true]] },
    {
      row: "pi-agent-ide-no-animations",
      value: true,
      flags: [["pi-agent-ide-no-animations", true]],
    },
    { row: "pi-agent-ide-yolo", value: undefined, flags: [["pi-agent-ide-yolo", undefined]] },
    { row: "ui.codemode", value: true, preferences: [["ui.codemode", "on"]] },
    { row: "ui.codemode", value: false, preferences: [["ui.codemode", "off"]] },
    { row: "lsp.idle-timeout", value: 2.5, preferences: [["lsp.idle-timeout", "2.5"]] },
    { row: "ui.codemode", value: undefined, preferences: [["ui.codemode", undefined]] },
    { row: "module.ide.lsp", value: "disabled", choices: [["ide.lsp", "disabled"]] },
    { row: "module.ide.lsp", value: "enabled", choices: [["ide.lsp", "enabled"]] },
    { row: "module.ide.lsp", value: undefined, choices: [["ide.lsp", "default"]] },
    { row: "preset", value: "text-editor", preset: "text-editor" },
    { row: "preset", value: undefined, preset: null },
  ];
  for (const scope of ["global", "project"] as const) {
    const f = await fixture();
    const reference = await fixture();
    const initial = {
      noAnimations: false,
      disabled: ["ide.doctor", "gone.module"],
      flags: { "other-extension-flag": true },
      preferences: { "other.setting": "keep" },
      future: { kept: 1 },
    };
    await f.write(scope, initial);
    await reference.write(scope, initial);
    for (const step of steps) {
      if (step.value === undefined) await reset(f, scope, step.row);
      else await set(f, scope, step.row, step.value);
      await saveModuleChoices(
        scope === "global" ? reference.globalPath : reference.projectPath,
        new Map(step.choices),
        new Map(step.flags),
        new Map(step.preferences),
        step.preset,
      );
      expect(await f.json(scope)).toEqual(await reference.json(scope));
    }
  }
});

test("a change written by the page is what /agent-ide-settings and startup read, and the reverse", async () => {
  const f = await fixture();
  await set(f, "global", "module.ide.lsp", "disabled");
  await set(f, "global", "ui.terminal", "disabled");
  await set(f, "project", "pi-agent-ide-yolo", true);
  const paths = { globalPath: f.globalPath, projectPath: f.projectPath };
  const config = await readPiAgentIdeExtensionsConfig(paths);
  expect(config.disabled).toEqual(["ide.lsp"]);
  expect(config.preferences?.["ui.terminal"]).toBe("disabled");
  expect(config.flags?.["pi-agent-ide-yolo"]).toBe(true);

  // The command saves; the page shows it.
  await saveModuleChoices(
    f.projectPath,
    new Map([["read.web", "disabled" as const]]),
    new Map([["pi-agent-ide-yolo", false]]),
    new Map([["lsp.idle-timeout", "4"]]),
  );
  const project = await read(f, "project");
  expect(project.values["module.read.web"]).toMatchObject({ value: "disabled", overridden: true });
  expect(project.values["pi-agent-ide-yolo"]).toMatchObject({ value: false, origin: "project" });
  expect(project.values["lsp.idle-timeout"]).toMatchObject({ value: 4, origin: "project" });
});

test("the disabled-module lists of both scopes merge, and a row says what the merge does", async () => {
  const f = await fixture();
  await f.write("global", { disabled: ["ide.lsp"] });
  await f.write("project", { disabled: ["read.web"], enabled: ["ide.lsp"] });
  for (const scope of ["global", "project"] as const) {
    const { values } = await read(f, scope);
    expect(values["module.ide.lsp"]?.note).toContain("Global");
    expect(values["module.read.web"]?.note).toContain("Project");
    // Dependants of a disabled module are off too.
    expect(values["module.read.web.html"]?.note).toContain("Effective: off");
    expect(values["module.ide.core"]?.note).toBe("Effective: on.");
  }
  const global = await read(f, "global");
  expect(global.values["module.ide.lsp"]).toMatchObject({ value: "disabled", overridden: true });
  const project = await read(f, "project");
  // The project asked for Enabled, but the global choice to disable still wins.
  expect(project.values["module.ide.lsp"]).toMatchObject({ value: "enabled", overridden: true });
  expect(project.values["module.ide.lsp"]?.note).toContain("Effective: off");
  expect(project.values["module.read.web"]).toMatchObject({ value: "disabled" });
});

test("flags and preferences follow Project over Global over default, with the legacy booleans", async () => {
  const f = await fixture();
  await f.write("global", {
    noAnimations: true,
    flags: { "pi-agent-ide-yolo": true },
    preferences: { "ui.diffs": "full" },
    preset: "text-editor",
  });
  await f.write("project", {
    flags: { "pi-agent-ide-yolo": false },
    preferences: { "ui.diffs": "disabled" },
  });
  const global = (await read(f, "global")).values;
  expect(global["pi-agent-ide-no-animations"]).toMatchObject({
    value: true,
    origin: "legacy",
    overridden: true,
  });
  expect(global["pi-agent-ide-yolo"]).toMatchObject({
    value: true,
    origin: "global",
    overridden: true,
  });
  expect(global["pi-agent-ide-yolo"]?.note).toContain("off");
  expect(global["ui.diffs"]).toMatchObject({ value: "full", overridden: true });
  expect(global["ui.diffs"]?.note).toContain("Disabled");
  const project = (await read(f, "project")).values;
  expect(project["pi-agent-ide-yolo"]).toMatchObject({
    value: false,
    origin: "project",
    overridden: true,
  });
  expect(project["pi-agent-ide-no-animations"]).toMatchObject({
    value: true,
    origin: "legacy",
    overridden: false,
  });
  expect(project.preset).toMatchObject({
    value: "text-editor",
    origin: "global",
    overridden: false,
  });
  // A reset removes the project's own value and inheritance returns.
  await reset(f, "project", "pi-agent-ide-yolo");
  expect((await read(f, "project")).values["pi-agent-ide-yolo"]).toMatchObject({
    value: true,
    origin: "global",
    overridden: false,
  });
  expect(await f.json("project")).not.toHaveProperty(["flags", "pi-agent-ide-yolo"]);
});

test("a saved value Agent IDE would reject is shown as the default and can be reset", async () => {
  const f = await fixture();
  await f.write("global", {
    preferences: { "ui.terminal": "sideways", "lsp.idle-timeout": "soon" },
  });
  const { values } = await read(f, "global");
  expect(values["ui.terminal"]).toMatchObject({ value: "compact", overridden: true });
  expect(values["ui.terminal"]?.note).toBeTruthy();
  expect(values["lsp.idle-timeout"]).toMatchObject({ value: 1.5, overridden: true });
  await reset(f, "global", "ui.terminal");
  expect((await f.json("global"))?.preferences).toEqual({ "lsp.idle-timeout": "soon" });
});

test("the reload result reports an effective change, not the written row", async () => {
  const f = await fixture();
  expect((await set(f, "global", "module.ide.lsp", "disabled")).reload).toBe("reload");
  // The project disables it too: the effective state does not change, so nothing is pending.
  expect((await set(f, "project", "module.ide.lsp", "disabled")).reload).toBe("live");
  expect((await reset(f, "global", "module.ide.lsp")).reload).toBe("live");
  expect((await reset(f, "project", "module.ide.lsp")).reload).toBe("reload");
  // A live setting never asks for a reload; a startup-only one does until it is back where it was.
  expect((await set(f, "global", "pi-agent-ide-yolo", true)).reload).toBe("live");
  expect((await set(f, "global", "pi-agent-ide-developer-mode", true)).reload).toBe("reload");
  expect((await set(f, "project", "pi-agent-ide-developer-mode", true)).reload).toBe("live");
  expect((await set(f, "global", "pi-agent-ide-no-diagnostic-buffer", false)).reload).toBe("live");
  // The preset switches modules off.
  expect((await set(f, "global", "preset", "text-editor")).reload).toBe("reload");
});

test("a write refuses a stale revision and an invalid file, and changes nothing", async () => {
  const f = await fixture();
  const { revision } = await read(f, "global");
  await f.write("global", { flags: { "pi-agent-ide-yolo": true } });
  await expect(
    adapter.set(f.ctx, {
      rowId: "ui.terminal",
      scope: "global",
      value: "full",
      expectedRevision: revision,
    }),
  ).rejects.toMatchObject({ code: "STALE_REVISION" });
  expect(await f.json("global")).toEqual({ flags: { "pi-agent-ide-yolo": true } });

  await f.write("project", { disabled: "ide.lsp" });
  await expect(read(f, "global")).rejects.toMatchObject({ code: "STORE_INVALID" });
  await expect(set(f, "global", "ui.terminal", "full")).rejects.toMatchObject({
    code: "STORE_INVALID",
  });
  expect(await f.json("global")).toEqual({ flags: { "pi-agent-ide-yolo": true } });
});

test("without a project the page reads and writes the global file only", async () => {
  const f = await fixture({ project: false });
  const { values } = await read(f, "global");
  expect(values["pi-agent-ide-yolo"]).toMatchObject({
    value: false,
    origin: "default",
    overridden: false,
  });
  await set(f, "global", "ui.terminal", "full");
  await set(f, "global", "module.ide.lsp", "disabled");
  expect(await f.json("global")).toMatchObject({
    preferences: { "ui.terminal": "full" },
    disabled: ["ide.lsp"],
  });
  expect(await f.json("project")).toBeUndefined();
});

test("a section reset removes only that section's values and keeps everything else", async () => {
  const f = await fixture();
  await f.write("global", {
    disabled: ["ide.lsp", "gone.module"],
    preferences: {
      "ui.terminal": "full",
      "ui.diffs": "full",
      "search.semantic.engine": "vera",
      "other.setting": "keep",
    },
    flags: { "pi-agent-ide-problem-reports": false, "pi-agent-ide-yolo": true, "other-flag": true },
  });
  const { revision } = await read(f, "global");
  await adapter.resetSection(f.ctx, {
    sectionId: "results",
    scope: "global",
    expectedRevision: revision,
  });
  expect(await f.json("global")).toEqual({
    disabled: ["ide.lsp", "gone.module"],
    enabled: [],
    preferences: { "search.semantic.engine": "vera", "other.setting": "keep" },
    flags: { "pi-agent-ide-yolo": true, "other-flag": true },
  });
});

test("the shared lock serialises the command's save and the page's write", async () => {
  const f = await fixture();
  const writes: Promise<unknown>[] = [];
  for (let index = 0; index < 8; index += 1)
    writes.push(
      saveModuleChoices(
        f.globalPath,
        new Map(),
        new Map(),
        new Map([[`other.setting${index}`, "1"]]),
      ),
    );
  await Promise.all(writes);
  const { revision } = await read(f, "global");
  await adapter.set(f.ctx, {
    rowId: "ui.terminal",
    scope: "global",
    value: "full",
    expectedRevision: revision,
  });
  const saved = (await f.json("global"))?.preferences as Record<string, string>;
  expect(Object.keys(saved)).toHaveLength(9);
});

test("a file another program changes reaches the running session like a save", async () => {
  const { registerModuleSettings } = await import("#src/composite/module-settings.ts");
  const f = await fixture();
  vi.stubEnv("PI_CODING_AGENT_DIR", f.agentDir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const emitted: { name: string; data: unknown }[] = [];
  const setStatus = vi.fn();
  const pi = {
    registerCommand: () => undefined,
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
      handlers.set(name, handler),
    events: {
      emit: (name: string, data: unknown) => emitted.push({ name, data }),
      on: () => () => undefined,
    },
  };
  registerModuleSettings(
    pi as never,
    [{ id: "pi-agent-ide-yolo", name: "YOLO", description: "", default: false }],
    AGENT_IDE_PREFERENCES,
  );
  await handlers.get("session_start")?.(
    {},
    { cwd: f.projectRoot, hasUI: true, ui: { setStatus, notify: vi.fn() } },
  );
  await set(f, "global", "ui.terminal", "full");
  await set(f, "global", "module.ide.lsp", "disabled");
  await vi.waitFor(
    () =>
      expect(setStatus).toHaveBeenCalledWith(
        "pi-agent-ide-reload",
        "Reload required (1; see settings)",
      ),
    { timeout: 8000 },
  );
  expect(
    emitted.some(
      (item) =>
        item.name === "pi-agent-ide/presentation-changed/v1" &&
        JSON.stringify(item.data).includes('"ui.terminal":"full"'),
    ),
  ).toBe(true);
  await set(f, "global", "module.ide.lsp", "default");
  await vi.waitFor(
    () => expect(setStatus).toHaveBeenLastCalledWith("pi-agent-ide-reload", undefined),
    { timeout: 8000 },
  );
  await handlers.get("session_shutdown")?.({}, {});
});
