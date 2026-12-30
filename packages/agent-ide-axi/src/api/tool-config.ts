import spawn from "cross-spawn";

import { inspectRecipeEvidence } from "pi-agent-doctor/api/evidence";
import type { ToolRecipe } from "pi-agent-doctor/api/catalog";
import {
  isExecutableAvailable,
  normalizeProcessEnvironment,
  projectProcessEnvironment,
} from "pi-agent-doctor/api/executable";
import { requiredValue } from "pi-agent-invariant";
import { spawnSync } from "node:child_process";
import { access, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
Current on-disk tool configuration version.
*/
export const TOOL_CONFIG_VERSION = 1 as const;
/** Executable name for user-facing tool provenance, without arguments or machine-specific paths. */
export function configuredExecutableName(command: readonly string[]): string {
  return path.win32.basename(requiredValue(command[0]));
}

/**
A direct process invocation. Shell expansion is never implicit.
*/
export interface ProcessConfig {
  readonly command: readonly string[];
  readonly cwd?: "project" | "file";
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly successExitCodes?: readonly number[];
}

/**
File selection shared by formatter and linter commands.
*/
export interface FileMatcherConfig {
  readonly extensions: readonly string[];

  /** Exact basenames accepted in addition to extensions, such as CMakeLists.txt. */
  readonly fileNames?: readonly string[];
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
}

/**
A formatter command that writes in place or returns formatted text.
*/
export interface FormatterCommandConfig extends FileMatcherConfig {
  readonly run: ProcessConfig;
  readonly output: "in-place" | "stdout";
}

/**
Versioned project formatter configuration.
*/
export interface FormattersConfig {
  readonly version: typeof TOOL_CONFIG_VERSION;
  readonly formatters: Readonly<Record<string, FormatterCommandConfig>>;
}

export type DiagnosticFormat =
  | "pi-json"
  | "eslint-json"
  | "sarif"
  | "checkstyle"
  | "gcc"
  | "clang"
  | "regex";

/**
Describes how a linter's output becomes Pi Agent IDE diagnostics.
*/
export interface DiagnosticParserConfig {
  readonly format: DiagnosticFormat;
  readonly pattern?: string;

  /** Column numbering used by a regex reporter; IDE diagnostics are always one-based. */
  readonly columnBase?: 0 | 1;
}

/**
A linter with separate read-only and optional fixing commands.
*/
export interface LinterCommandConfig extends FileMatcherConfig {
  /** False keeps this entry configured but excludes it from automatic lint selection. */
  readonly enabled?: boolean;
  readonly check: ProcessConfig;
  readonly fix?: ProcessConfig;
  readonly diagnostics: DiagnosticParserConfig;
}

/**
Versioned project linter configuration.
*/
export interface LintersConfig {
  readonly version: typeof TOOL_CONFIG_VERSION;
  readonly linters: Readonly<Record<string, LinterCommandConfig>>;
}

/**
Captured result from a configured process.
*/
export interface ProcessResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  /** Set when the command was stopped because it ran longer than its timeout. */
  readonly timedOut?: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/**
Configuration files supported by the layered tool loader.
*/
export type ToolConfigName = "formatters" | "linters" | "lsp-servers";

/**
The origin of one effective formatter, linter, or LSP entry.
*/
export type ToolConfigLayer = "project" | "global" | "built-in";

/**
Physical files consulted for one tool configuration category.
*/
export interface ToolConfigPaths {
  readonly project: string;
  readonly global: string;
  readonly builtIn: string;
}

/**
One validated entry in the effective layered configuration.
*/
export interface EffectiveToolConfigEntry<T> {
  readonly id: string;
  readonly config: T;
  readonly layer: ToolConfigLayer;
  readonly sourcePath: string;
}

/**
Validated entries in runtime resolution order, with their source files.
*/
export interface EffectiveToolConfig<T> {
  readonly entries: readonly EffectiveToolConfigEntry<T>[];
  readonly paths: ToolConfigPaths;
}

/** Owned project and user-global config access. Missing optional files must throw ENOENT. */
export interface ToolConfigLayerAccess {
  paths(
    projectRoot: string,
    name: ToolConfigName,
    signal?: AbortSignal,
  ): Promise<Pick<ToolConfigPaths, "project" | "global">>;
  readText(source: string, signal?: AbortSignal): Promise<string>;
}
/**
Optional environment inputs used to resolve global tool configuration.
*/
export interface LayeredToolConfigOptions {
  /** Read project/global layers through their owner; built-in recipes stay with this package. */
  readonly layerAccess?: ToolConfigLayerAccess;
  /** Cancel layer discovery and reads before parsing or starting a configured tool. */
  readonly signal?: AbortSignal;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;

  /** Exclude user-global overrides when resolving an external project. */
  readonly includeGlobal?: boolean;

  /** Require native project evidence before enabling a built-in recipe. */
  readonly requireBuiltInEvidence?: boolean;
}

/**
Resolves the nearest category-specific tooling root for a file or folder outside the current
project. Paths inside the current project keep that project's existing tool context.
*/
export async function resolveExternalToolProjectRoot(
  currentProjectRoot: string,
  filePath: string,
  configName: ToolConfigName,
  recipes: readonly ToolRecipe[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const current = path.resolve(currentProjectRoot);
  const target = path.resolve(current, filePath);
  if (isPathInside(current, target)) return current;

  // A folder names no language, so any recipe can mark its project, the folder's own included.
  const folder = await isDirectory(target, signal);
  const relevantRecipes = folder
    ? recipes
    : recipes.filter((recipe) => recipeMatchesFile(recipe, target));
  let directory = folder ? target : path.dirname(target);
  for (;;) {
    signal?.throwIfAborted();
    // A folder without a project takes none from the home folder or above.
    if (folder && directory !== target && isPathInside(directory, os.homedir())) return undefined;
    if (await fileExists(projectIdeConfigPath(directory, configName), signal)) return directory;
    const evidence = await inspectRecipeEvidence(directory, relevantRecipes, undefined, signal);
    if ([...evidence.values()].some((item) => item.score > 0)) return directory;
    // Nor from outside its own repository.
    if (folder && (await fileExists(path.join(directory, ".git"), signal))) return undefined;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}
/**
Resolves the project-local Pi Agent IDE configuration directory.
*/
export function projectIdeConfigDirectory(projectRoot: string): string {
  return path.join(projectRoot, ".pi", "pi-agent-ide");
}

/**
Resolves a named project-local Pi Agent IDE JSON file.
*/
export function projectIdeConfigPath(projectRoot: string, name: ToolConfigName): string {
  return path.join(projectIdeConfigDirectory(projectRoot), `${name}.json`);
}

/**
Resolves project, global, and package-built-in files for one tool category.
*/
export function resolveToolConfigPaths(
  projectRoot: string,
  name: ToolConfigName,
  options: LayeredToolConfigOptions = {},
): ToolConfigPaths {
  const environment = options.environment ?? process.env;
  const configuredAgentDirectory = environment.PI_CODING_AGENT_DIR?.trim();
  const agentDirectory =
    configuredAgentDirectory === undefined || configuredAgentDirectory.length === 0
      ? path.join(options.homeDirectory ?? os.homedir(), ".pi", "agent")
      : path.resolve(configuredAgentDirectory);
  return {
    project: projectIdeConfigPath(projectRoot, name),
    global: path.join(agentDirectory, "extensions", "pi-agent-ide", `${name}.json`),
    builtIn: fileURLToPath(new URL(`tool-config/${name}.json`, import.meta.url)),
  };
}

/**
Loads and validates all present layers, replaces lower entries by ID, and preserves layer priority.
*/
export async function loadLayeredToolConfig<T>(
  projectRoot: string,
  name: ToolConfigName,
  parseEntries: (value: unknown) => Readonly<Record<string, T>>,
  options: LayeredToolConfigOptions = {},
): Promise<EffectiveToolConfig<T>> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const layerAccess = options.layerAccess;
  if (projectRoot.includes("://") && !layerAccess)
    throw Object.assign(new Error("No config owner for this project"), {
      code: "UNSUPPORTED_SOURCE",
    });
  const paths = {
    ...resolveToolConfigPaths(projectRoot, name, options),
    ...(layerAccess ? await layerAccess.paths(projectRoot, name, signal) : {}),
  };
  const layers = [
    { layer: "project", sourcePath: paths.project, optional: true },
    ...(options.includeGlobal === false
      ? []
      : [{ layer: "global" as const, sourcePath: paths.global, optional: true }]),
    { layer: "built-in", sourcePath: paths.builtIn, optional: false },
  ] as const;
  const entries: EffectiveToolConfigEntry<T>[] = [];
  const claimedIds = new Set<string>();

  for (const source of layers) {
    signal?.throwIfAborted();
    const parsed = await readToolConfigLayer(
      source,
      name,
      parseEntries,
      source.layer !== "built-in" && layerAccess
        ? (value) => layerAccess.readText(value, signal)
        : undefined,
      signal,
    );

    for (const [id, config] of Object.entries(parsed)) {
      if (claimedIds.has(id)) {
        continue;
      }

      claimedIds.add(id);
      entries.push({ id, config, layer: source.layer, sourcePath: source.sourcePath });
    }
  }

  return { entries, paths };
}

/**
Returns whether a configured matcher accepts a project file.
*/
export function matchesConfiguredFile(
  config: FileMatcherConfig,
  filePath: string,
  projectRoot: string,
): boolean {
  const extension = path.extname(filePath).toLowerCase();

  if (
    config.extensions.every(
      (candidate) => !(normalizeExtension(candidate) === extension || candidate === "*"),
    ) &&
    !config.fileNames?.some((name) =>
      process.platform === "win32"
        ? name.toLowerCase() === path.basename(filePath).toLowerCase()
        : name === path.basename(filePath),
    )
  ) {
    return false;
  }

  const relative = path.relative(projectRoot, filePath).split(path.sep).join("/");
  const matches = (patterns: readonly string[] | undefined): boolean =>
    patterns?.some((pattern) => path.matchesGlob(relative, pattern)) ?? false;

  return (config.include === undefined || matches(config.include)) && !matches(config.exclude);
}

/**
Selects an explicit override first, then an available built-in with the strongest native evidence.
A missing native choice never falls back to an unrelated installed tool.
*/
export function selectConfiguredEntry<T extends FileMatcherConfig>(
  entries: readonly EffectiveToolConfigEntry<T>[],
  availableBuiltIns: ReadonlySet<string>,
  evidence: ReadonlyMap<string, { readonly score: number }>,
  filePath: string,
  projectRoot: string,
): EffectiveToolConfigEntry<T> | undefined {
  const absolute = path.resolve(projectRoot, filePath);
  const matching = entries.filter((entry) =>
    matchesConfiguredFile(entry.config, absolute, projectRoot),
  );
  const override = matching.find((entry) => entry.layer !== "built-in");
  if (override !== undefined) return override;
  const score = Math.max(0, ...matching.map((entry) => evidence.get(entry.id)?.score ?? 0));
  return matching.find(
    (entry) => availableBuiltIns.has(entry.id) && (evidence.get(entry.id)?.score ?? 0) === score,
  );
}

/**
Returns whether a configured process executable can be launched from the project.
*/
export async function hasConfiguredExecutable(
  config: ProcessConfig,
  projectRoot: string,
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  assertProcessConfig(config, "process");
  const executable = requiredValue(config.command[0]).replaceAll("{project}", projectRoot);
  const effectiveEnvironment = createConfiguredProcessEnvironment(config, projectRoot, environment);
  return isExecutableAvailable(executable, projectRoot, effectiveEnvironment, signal);
}

/** Owner probes and evidence for configured formatter and linter registries. */
export interface ToolRuntimeConfigOptions extends LayeredToolConfigOptions {
  readonly executableAvailability?: (
    configs: readonly ProcessConfig[],
    signal?: AbortSignal,
  ) => Promise<readonly boolean[]>;
  readonly recipeEvidence?: (
    recipes: readonly ToolRecipe[],
    signal?: AbortSignal,
  ) => Promise<ReadonlyMap<string, { readonly score: number }>>;
}

/** Resolve built-in availability and evidence without using controller probes for URI projects. */
export async function toolRuntimeEvidence(
  directory: string,
  commands: readonly { readonly id: string; readonly config: ProcessConfig }[],
  recipes: readonly ToolRecipe[],
  options: ToolRuntimeConfigOptions,
): Promise<{
  available: ReadonlySet<string>;
  evidence: ReadonlyMap<string, { readonly score: number }>;
}> {
  options.signal?.throwIfAborted();
  if (directory.includes("://") && !options.executableAvailability)
    throw Object.assign(new Error("Tool probes require their resource owner"), {
      code: "UNSUPPORTED_SOURCE",
    });
  const availability = options.executableAvailability
    ? await options.executableAvailability(
        commands.map((entry) => entry.config),
        options.signal,
      )
    : await Promise.all(
        commands.map((entry) =>
          hasConfiguredExecutable(
            entry.config,
            directory,
            options.environment ?? process.env,
            options.signal,
          ),
        ),
      );
  options.signal?.throwIfAborted();
  if (
    availability.length !== commands.length ||
    availability.some((value) => typeof value !== "boolean")
  )
    throw new TypeError("Invalid tool executable availability report");
  const evidence = options.recipeEvidence
    ? await options.recipeEvidence(recipes, options.signal)
    : await inspectRecipeEvidence(directory, recipes, undefined, options.signal);
  options.signal?.throwIfAborted();
  return {
    available: new Set(
      commands
        .filter(
          (entry, index) =>
            availability[index] === true &&
            (!options.requireBuiltInEvidence || (evidence.get(entry.id)?.score ?? 0) > 0),
        )
        .map((entry) => entry.id),
    ),
    evidence,
  };
}
/** Source identities and cancellation for one configured command. */
export interface ConfiguredProcessContext {
  readonly projectRoot: string;
  readonly filePath: string;
  readonly input?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly processAccess?: ConfiguredProcessAccess;
}

/** Runs a validated command in its resource owner's environment, without local fallback. */
export interface ConfiguredProcessAccess {
  run(config: ProcessConfig, context: ConfiguredProcessContext): Promise<ProcessResult>;
}
/** Runs a configured command through its owner, or uses the local process environment. */
export async function runConfiguredProcess(
  config: ProcessConfig,
  context: ConfiguredProcessContext,
): Promise<ProcessResult> {
  assertProcessConfig(config, "process");
  if (context.processAccess) return context.processAccess.run(config, context);
  if (context.projectRoot.includes("://") || context.filePath.includes("://"))
    throw Object.assign(new Error("No process owner for this resource"), {
      code: "UNSUPPORTED_SOURCE",
    });
  const command = config.command.map((part) => expandPlaceholders(part, context));
  const executable = requiredValue(command[0]);
  const arguments_ = command.slice(1);
  const cwd = config.cwd === "file" ? path.dirname(context.filePath) : context.projectRoot;
  const accepted = config.successExitCodes ?? [0];
  const environment = createConfiguredProcessEnvironment(
    config,
    context.projectRoot,
    context.env ?? process.env,
  );

  context.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, arguments_, {
      cwd,
      env: environment,
      // A process group lets cancellation stop the processes the command starts, such as the
      // cargo, clippy-driver and rustc processes behind the rustup `cargo` proxy.
      detached: process.platform !== "win32",
      stdio: [context.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const stop = () => killProcessTree(child.pid);
    const onAbort = () => {
      stop();
      reject(context.signal?.reason ?? new Error("The operation was aborted"));
    };
    context.signal?.addEventListener("abort", onAbort, { once: true });
    if (child.pid !== undefined) runningProcessTrees.add(child.pid);
    const settle = () => {
      clearTimeout(timeout);
      context.signal?.removeEventListener("abort", onAbort);
      if (child.pid !== undefined) runningProcessTrees.delete(child.pid);
    };
    let stdout = "";
    let stderr = "";
    const childStdout = requiredValue(child.stdout);
    const childStderr = requiredValue(child.stderr);
    let isTimedOut = false;
    const timeout = setTimeout(() => {
      isTimedOut = true;
      stop();
    }, config.timeoutMs ?? 30_000);
    childStdout.setEncoding("utf8");
    childStderr.setEncoding("utf8");
    childStdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    childStderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    if (context.input !== undefined && child.stdin) {
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          stop();
          reject(error);
        }
      });
      child.stdin.end(context.input);
    }
    child.on("error", (error) => {
      settle();
      reject(error);
    });
    child.on("close", (exitCode) => {
      settle();
      resolve({
        ok: !isTimedOut && exitCode !== null && accepted.includes(exitCode),
        exitCode,
        ...(isTimedOut && { timedOut: true }),
        stdout,
        stderr,
      });
    });
  });
}

/** Process groups (POSIX) or root processes (Windows) of configured commands still running. */
const runningProcessTrees = new Set<number>();
// Detached commands do not receive the terminal's hangup, so stop them when Pi exits.
process.once("exit", () => {
  for (const pid of runningProcessTrees) killProcessTree(pid);
});

/** Stops a configured command together with the processes it started. */
function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  runningProcessTrees.delete(pid);
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The whole group has already exited.
  }
}

/**
Runs a formatter command and writes stdout mode back to the source file.
*/
export async function runConfiguredFormatter(
  config: FormatterCommandConfig,
  context: {
    readonly projectRoot: string;
    readonly filePath: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stdin?: boolean;
  },
): Promise<{ readonly ok: boolean; readonly changed: boolean }> {
  const before = await readFile(context.filePath, "utf8");
  const result = await runConfiguredProcess(config.run, {
    ...context,
    input: context.stdin ? before : undefined,
  });

  if (!result.ok) {
    // Preserve actual writes: a formatter failure does not authorize overwriting this file.
    const after = await readFile(context.filePath, "utf8");
    return { ok: false, changed: after !== before };
  }

  if (config.output === "stdout" && result.stdout !== before) {
    if (context.stdin && (await readFile(context.filePath, "utf8")) !== before)
      throw new Error("File changed during formatting");
    await writeFile(context.filePath, result.stdout, "utf8");
  }

  const after = await readFile(context.filePath, "utf8");
  return { ok: true, changed: before !== after };
}

/**
Validates and returns a formatter configuration object.
*/
export function parseFormattersConfig(value: unknown): FormattersConfig {
  const root = configRoot(value, "formatters");

  for (const [name, entry] of Object.entries(root.entries)) {
    const record = configRecord(entry, `formatter ${name}`);
    assertMatcher(record, `formatter ${name}`);
    assertProcessConfig(record.run, `formatter ${name}.run`);

    if (record.output !== "in-place" && record.output !== "stdout") {
      throw new Error(`formatter ${name}.output must be in-place or stdout`);
    }
  }

  return value as FormattersConfig;
}

/**
Validates and returns a linter configuration object.
*/
export function parseLintersConfig(value: unknown): LintersConfig {
  const root = configRoot(value, "linters");
  const formats: ReadonlySet<string> = new Set([
    "pi-json",
    "eslint-json",
    "sarif",
    "checkstyle",
    "gcc",
    "clang",
    "regex",
  ]);

  for (const [name, entry] of Object.entries(root.entries)) {
    const record = configRecord(entry, `linter ${name}`);
    if (record.enabled !== undefined && typeof record.enabled !== "boolean") {
      throw new TypeError(`linter ${name}.enabled must be a boolean`);
    }
    assertMatcher(record, `linter ${name}`);
    assertProcessConfig(record.check, `linter ${name}.check`);

    if (record.fix !== undefined) {
      assertProcessConfig(record.fix, `linter ${name}.fix`);
    }

    const diagnostics = configRecord(record.diagnostics, `linter ${name}.diagnostics`);

    if (!formats.has(String(diagnostics.format))) {
      throw new Error(`linter ${name} has an unsupported diagnostics format`);
    }

    if (
      diagnostics.columnBase !== undefined &&
      (diagnostics.format !== "regex" ||
        (diagnostics.columnBase !== 0 && diagnostics.columnBase !== 1))
    ) {
      throw new Error(`linter ${name} columnBase must be 0 or 1 for regex diagnostics`);
    }
    if (diagnostics.format === "regex" && typeof diagnostics.pattern !== "string") {
      throw new Error(`linter ${name} regex diagnostics require pattern`);
    }
  }

  return value as LintersConfig;
}

function configRoot(
  value: unknown,
  key: "formatters" | "linters",
): { readonly entries: Record<string, unknown> } {
  const root = configRecord(value, "tool config");

  if (root.version !== TOOL_CONFIG_VERSION) {
    throw new Error(`tool config version must be ${TOOL_CONFIG_VERSION}`);
  }

  const entries = configRecord(root[key], key);
  return { entries };
}

function assertMatcher(record: Record<string, unknown>, label: string): void {
  assertStringArray(record.extensions, `${label}.extensions`, false);

  if (record.fileNames !== undefined)
    assertStringArray(record.fileNames, `${label}.fileNames`, false);

  if (record.include !== undefined) {
    assertStringArray(record.include, `${label}.include`, false);
  }

  if (record.exclude !== undefined) {
    assertStringArray(record.exclude, `${label}.exclude`, true);
  }
}

function assertProcessConfig(value: unknown, label: string): asserts value is ProcessConfig {
  const record = configRecord(value, label);
  assertStringArray(record.command, `${label}.command`, false);

  if (record.cwd !== undefined && record.cwd !== "project" && record.cwd !== "file") {
    throw new Error(`${label}.cwd must be project or file`);
  }

  if (
    record.timeoutMs !== undefined &&
    (!Number.isFinite(record.timeoutMs) || Number(record.timeoutMs) <= 0)
  ) {
    throw new Error(`${label}.timeoutMs must be positive`);
  }

  if (
    record.successExitCodes !== undefined &&
    (!Array.isArray(record.successExitCodes) ||
      record.successExitCodes.some((code) => !Number.isInteger(code)))
  ) {
    throw new Error(`${label}.successExitCodes must contain integers`);
  }

  if (record.env !== undefined) {
    const environment = configRecord(record.env, `${label}.env`);

    if (Object.values(environment).some((item) => typeof item !== "string")) {
      throw new Error(`${label}.env values must be strings`);
    }
  }
}

function assertStringArray(
  value: unknown,
  label: string,
  allowEmpty: boolean,
): asserts value is string[] {
  if (
    !Array.isArray(value) ||
    (!allowEmpty && value.length === 0) ||
    value.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    throw new Error(`${label} must be ${allowEmpty ? "an" : "a non-empty"} array of strings`);
  }
}

function configRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }

  return value as Record<string, unknown>;
}

function normalizeExtension(extension: string): string {
  return extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
}

async function readToolConfigLayer<T>(
  source: {
    readonly layer: ToolConfigLayer;
    readonly sourcePath: string;
    readonly optional: boolean;
  },
  name: ToolConfigName,
  parseEntries: (value: unknown) => Readonly<Record<string, T>>,
  readText?: (source: string) => Promise<string>,
  signal?: AbortSignal,
): Promise<Readonly<Record<string, T>>> {
  signal?.throwIfAborted();
  let raw: string;

  try {
    raw = readText
      ? await readText(source.sourcePath)
      : await readFile(source.sourcePath, { encoding: "utf8", signal });
  } catch (error) {
    signal?.throwIfAborted();
    if (source.optional && isMissingFile(error)) {
      return {};
    }

    throw new Error(
      `Cannot read ${source.layer} ${name} config at ${source.sourcePath}: ${errorMessage(error)}`,
      { cause: error },
    );
  }

  signal?.throwIfAborted();
  try {
    return parseEntries(JSON.parse(raw));
  } catch (error) {
    throw new Error(
      `Invalid ${source.layer} ${name} config at ${source.sourcePath}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
Builds the environment used to launch a configured project tool.
*/
export function createConfiguredProcessEnvironment(
  config: Pick<ProcessConfig, "command" | "env">,
  projectRoot: string,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return projectProcessEnvironment(projectRoot, {
    ...normalizeProcessEnvironment(environment),
    ...normalizeProcessEnvironment(config.env ?? {}),
  });
}

function expandPlaceholders(
  value: string,
  context: { readonly projectRoot: string; readonly filePath: string },
): string {
  const relativeFile = path.relative(context.projectRoot, context.filePath);
  return value
    .replaceAll("{project}", context.projectRoot)
    .replaceAll("{fileDir}", path.dirname(context.filePath))
    .replaceAll("{relativeFile}", relativeFile)
    .replaceAll("{file}", context.filePath);
}

/** Match a native recipe against a source basename and extension without filesystem access. */
export function recipeMatchesFile(recipe: ToolRecipe, file: string): boolean {
  const extension = path.extname(file).toLowerCase();
  const basename = path.basename(file);
  const matches = (extensions: readonly string[], fileNames: readonly string[] = []): boolean =>
    extensions.some((candidate) => normalizeExtension(candidate) === extension) ||
    fileNames.some((candidate) => candidate === basename);

  if (recipe.formatter) return matches(recipe.formatter.extensions, recipe.formatter.fileNames);
  if (recipe.linter) return matches(recipe.linter.extensions, recipe.linter.fileNames);
  if (recipe.lsp) {
    return matches(
      Object.values(recipe.lsp.languageIds).flat(),
      Object.values(recipe.lsp.fileNames ?? {}).flat(),
    );
  }
  return false;
}
async function fileExists(file: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    await access(file);
    signal?.throwIfAborted();
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

async function isDirectory(target: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const found = await stat(target).catch(() => undefined);
  signal?.throwIfAborted();
  return found?.isDirectory() === true;
}

function isPathInside(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return (
    relative === "" ||
    // This checks containment; it does not construct a parent-relative path.
    // eslint-disable-next-line repo/no-parent-paths
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}
