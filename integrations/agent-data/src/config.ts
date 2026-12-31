import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  canonicalProjectPath as canonical,
  LinearProjectReadError,
  readNearestLinearProject,
} from "pi-agent-ide/api/linear-project";
import { AgentDataError } from "#agent-data/errors.ts";
import { TASK_PREFIX } from "#agent-data/identifiers.ts";
import { DOMAINS, type Domain } from "#agent-data/providers.ts";
import { git } from "#agent-data/storage/git.ts";

/**
 * Where a domain keeps its data. `default` leaves the domain to the extension that handles it
 * without a provider of this integration: Linear for tasks, Supabase for state and milestones,
 * and the store that `pi-agent-memory.json` lists for the project, if any, for memory. `circus` is the
 * personal memory of the user in Circus.
 */
export type ProviderChoice = "default" | "local" | "linear" | "supabase" | "circus";

const ALLOWED: Readonly<Record<Domain, readonly ProviderChoice[]>> = {
  tasks: ["default", "local", "linear"],
  state: ["default", "local", "supabase"],
  milestones: ["default", "local", "supabase"],
  memory: ["default", "local", "circus"],
};

export const DEFAULT_TASK_PREFIX = "TASK";

/** A relative folder below the local folder; it cannot be the task, state or lock folders. */
const MEMORY_FOLDER =
  /^(?!tasks(?:\/|$))[A-Za-z0-9][A-Za-z0-9_-]*(?:\/[A-Za-z0-9][A-Za-z0-9_-]*)*$/u;

export interface LocalConfig {
  /** The absolute folder of the local provider; it lies outside the project. */
  readonly folder: string;
  /** The prefix of new local task identifiers, such as `AGENT` for `AGENT-12`. */
  readonly taskPrefix: string;
  /** Where memory records live below `folder`, such as `memory` (the default) or `notes/memory`. */
  readonly memoryFolder?: string;
}

/** The Linear workspace and team of the Linear task provider. */
export interface LinearConfig {
  /** The workspace slug, such as `acme` in `linear.app/acme`. */
  readonly workspace: string;
  /** The team name or key that owns new tasks and bounds listing and search. */
  readonly team: string;
}

export interface AgentDataConfig {
  /** The project directory whose entry applied; undefined when the config has none for this session. */
  readonly project: string | undefined;
  readonly providers: Readonly<Record<Domain, ProviderChoice>>;
  readonly local: LocalConfig | undefined;
  /** Explicit Linear workspace and team from a project entry. */
  readonly linear?: LinearConfig | undefined;
  /** Linear binding selected by the global opt-in when no project entry applies. */
  readonly linearProject?: { readonly workspace: string; readonly project: string } | undefined;
}

const UNCONFIGURED: AgentDataConfig = {
  project: undefined,
  providers: { tasks: "default", state: "default", milestones: "default", memory: "default" },
  local: undefined,
};

/**
 * `${PI_CODING_AGENT_DIR:-~/.pi/agent}/config/pi-agent-data.json`, or the file that
 * `PI_AGENT_DATA_CONFIG` names.
 */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_AGENT_DATA_CONFIG) return path.resolve(env.PI_AGENT_DATA_CONFIG);
  const agentDir = env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "config", "pi-agent-data.json");
}

/** Whether a task that is in Circus is read and saved there. Another mistake in the file fails in `resolveConfig`. */
export async function usesCircusTasks(file: string): Promise<boolean> {
  try {
    const config = JSON.parse(await readFile(file, "utf8")) as { circusTasks?: unknown } | null;
    return config?.circusTasks === true;
  } catch {
    return false;
  }
}

function bad(message: string): AgentDataError {
  return new AgentDataError("AGENT_DATA_CONFIG_INVALID", message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw bad(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function noOtherKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw bad(`${label} has an unknown key "${unknown}".`);
}

function inside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  // oxlint-disable-next-line repo/no-parent-paths -- the check that a path stays below its parent
  const above = relative === ".." || relative.startsWith(`..${path.sep}`);
  return !above && !path.isAbsolute(relative);
}

function ancestors(directory: string): string[] {
  const chain: string[] = [];
  for (let current = directory; ; current = path.dirname(current)) {
    chain.push(current);
    if (path.dirname(current) === current) return chain;
  }
}

/** The work tree roots of `directory`: its own and, in a linked worktree, the main one. */
async function repositoryRoots(directory: string): Promise<string[]> {
  const roots: string[] = [];
  try {
    roots.push((await git(directory, ["rev-parse", "--show-toplevel"])).trim());
    const common = (
      await git(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    ).trim();
    if (path.basename(common) === ".git") roots.push(path.dirname(common));
  } catch {
    // Not in Git: the directory alone identifies the project.
  }
  return roots.filter((root, index) => root && roots.indexOf(root) === index);
}

function parseProject(
  entry: unknown,
  label: string,
): { providers: Record<Domain, ProviderChoice>; local: unknown; linear: unknown } {
  const project = record(entry, label);
  noOtherKeys(project, ["providers", "local", "linear"], label);
  const configured =
    project.providers === undefined ? {} : record(project.providers, `${label}.providers`);
  noOtherKeys(configured, DOMAINS, `${label}.providers`);
  const providers = { ...UNCONFIGURED.providers } as Record<Domain, ProviderChoice>;
  for (const domain of DOMAINS) {
    const choice = configured[domain];
    if (choice === undefined) continue;
    if (typeof choice !== "string" || !(ALLOWED[domain] as readonly string[]).includes(choice)) {
      throw bad(`${label}.providers.${domain} must be one of: ${ALLOWED[domain].join(", ")}.`);
    }
    providers[domain] = choice as ProviderChoice;
  }
  return { providers, local: project.local, linear: project.linear };
}

const LINEAR_WORKSPACE = /^[A-Za-z0-9_-]{1,100}$/u;

function parseLinear(value: unknown, label: string): LinearConfig {
  const linear = record(value, label);
  noOtherKeys(linear, ["workspace", "team"], label);
  const { workspace, team } = linear;
  if (typeof workspace !== "string" || !LINEAR_WORKSPACE.test(workspace))
    throw bad(`${label}.workspace must be the Linear workspace slug.`);
  if (typeof team !== "string" || !team.trim() || team.length > 100)
    throw bad(`${label}.team must be the name or key of a Linear team.`);
  return { workspace, team };
}

function parseLocal(value: unknown, label: string): LocalConfig {
  const local = record(value, label);
  noOtherKeys(local, ["folder", "taskPrefix", "memoryFolder"], label);
  const { folder, taskPrefix = DEFAULT_TASK_PREFIX, memoryFolder } = local;
  if (typeof folder !== "string" || !path.isAbsolute(folder))
    throw bad(`${label}.folder must be an absolute path.`);
  if (typeof taskPrefix !== "string" || !TASK_PREFIX.test(taskPrefix)) {
    throw bad(
      `${label}.taskPrefix must be 1 to 10 upper case letters and digits, starting with a letter.`,
    );
  }
  if (
    memoryFolder !== undefined &&
    (typeof memoryFolder !== "string" || !MEMORY_FOLDER.test(memoryFolder))
  ) {
    throw bad(
      `${label}.memoryFolder must be a relative folder path of letters, digits, dots, hyphens and underscores, such as "memory".`,
    );
  }
  return {
    folder: path.resolve(folder),
    taskPrefix,
    ...(memoryFolder === undefined ? {} : { memoryFolder }),
  };
}

/**
 * Resolve the config of the project that holds `cwd`. The config file lives outside every
 * project and maps a project's canonical directory to its providers:
 *
 * ```json
 * { "projects": { "/work/app": {
 *     "providers": { "tasks": "local", "state": "local", "milestones": "local", "memory": "local" },
 *     "local": { "folder": "/data/app-agent-data", "taskPrefix": "APP" } } } }
 * ```
 *
 * The entry applies to `cwd` when its key is `cwd`, a folder above it, or the main work tree
 * of the Git repository whose linked worktree `cwd` is. Without an entry, the global
 * `linearProjectTasks` opt-in selects a Linear provider from the nearest `.linear-project`.
 * Without the file, every domain is `default`. Edits apply without a reload.
 */
export async function resolveConfig(
  cwd: string,
  options: { readonly file?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<AgentDataConfig> {
  const file = options.file ?? configPath(options.env);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && (error as { code?: string }).code === "ENOENT")
      return UNCONFIGURED;
    throw bad(`The config file ${file} cannot be read.`);
  }
  let projects: Record<string, unknown>;
  let linearProjectTasks: boolean;
  try {
    const parsed = record(JSON.parse(raw), "The config");
    noOtherKeys(parsed, ["projects", "linearProjectTasks", "circusTasks"], "The config");
    if (parsed.circusTasks !== undefined && typeof parsed.circusTasks !== "boolean")
      throw bad("circusTasks must be a boolean.");
    if (parsed.linearProjectTasks !== undefined && typeof parsed.linearProjectTasks !== "boolean")
      throw bad("linearProjectTasks must be a boolean.");
    linearProjectTasks = parsed.linearProjectTasks === true;
    projects = parsed.projects === undefined ? {} : record(parsed.projects, "projects");
  } catch (error) {
    throw error instanceof AgentDataError
      ? error
      : bad(`The config file ${file} is not valid JSON.`);
  }
  const directory = await canonical(cwd);
  const keys = new Map<string, string>();
  for (const key of Object.keys(projects)) {
    if (!path.isAbsolute(key))
      throw bad(`The project key ${JSON.stringify(key)} must be an absolute directory.`);
    keys.set(await canonical(key), key);
  }
  const repositories = await repositoryRoots(directory);
  const candidates = [directory, ...ancestors(directory), ...repositories.flatMap(ancestors)];
  const project = candidates.find((candidate) => keys.has(candidate));
  if (project === undefined) {
    if (!linearProjectTasks) return UNCONFIGURED;
    let found: Awaited<ReturnType<typeof readNearestLinearProject>>;
    try {
      found = await readNearestLinearProject(directory);
    } catch (error) {
      if (error instanceof LinearProjectReadError) throw bad(`Cannot read ${error.file}.`);
      throw error;
    }
    if (!found) return UNCONFIGURED;
    const { file, contents } = found;
    let binding: Record<string, unknown>;
    try {
      binding = record(JSON.parse(contents), file);
    } catch {
      throw bad(`${file} must contain a workspace and project.`);
    }
    if (
      typeof binding.workspace !== "string" ||
      !LINEAR_WORKSPACE.test(binding.workspace) ||
      typeof binding.project !== "string" ||
      !binding.project.trim()
    )
      throw bad(`${file} must contain a workspace and project.`);
    return {
      ...UNCONFIGURED,
      providers: { ...UNCONFIGURED.providers, tasks: "linear" },
      linearProject: { workspace: binding.workspace, project: binding.project.trim() },
    };
  }
  const key = keys.get(project) ?? project;
  const label = `projects[${JSON.stringify(key)}]`;
  const { providers, local, linear: rawLinear } = parseProject(projects[key], label);
  const needsLocal = DOMAINS.some((domain) => providers[domain] === "local");
  if (local !== undefined && !needsLocal)
    throw bad(`${label}.local is set but no domain uses the local provider.`);
  const needsLinear = providers.tasks === "linear";
  if (rawLinear !== undefined && !needsLinear)
    throw bad(`${label}.linear is set but providers.tasks is not "linear".`);
  if (needsLinear && rawLinear === undefined)
    throw bad(`${label}.linear.workspace and .team are required by the Linear provider.`);
  const linear = needsLinear ? parseLinear(rawLinear, `${label}.linear`) : undefined;
  if (!needsLocal) return { project, providers, local: undefined, ...(linear ? { linear } : {}) };
  if (local === undefined) throw bad(`${label}.local.folder is required by the local provider.`);
  const parsedLocal = parseLocal(local, `${label}.local`);
  const folder = await canonical(parsedLocal.folder);
  const protectedRoots = [project, directory, ...repositories];
  if (protectedRoots.some((root) => inside(folder, root))) {
    throw bad(`${label}.local.folder must be outside the project and its repository.`);
  }
  return { project, providers, local: { ...parsedLocal, folder }, ...(linear ? { linear } : {}) };
}
