import { CircusTasks, hcIn, type RunHc } from "#agent-data/circus/client.ts";
import {
  createCircusCards,
  createCircusMilestones,
  createCircusState,
} from "#agent-data/circus/provider.ts";
import {
  type AgentDataConfig,
  configPath,
  type ProviderChoice,
  resolveConfig,
  usesCircusTasks,
} from "#agent-data/config.ts";
import { createLocalProviders, type LocalProviders } from "#agent-data/local/index.ts";
import { createLinearOperations } from "#agent-data/linear/operations.ts";
import { LinearTaskProvider } from "#agent-data/linear/provider.ts";
import { projectTeam } from "#agent-data/linear/project.ts";
import type { TaskProvider } from "#agent-data/providers.ts";
import { createSupabaseProviders, type SupabaseProviders } from "#agent-data/supabase/provider.ts";
import type { StoresOf, TaskStateStores } from "./service.ts";

/**
 * Picks the state and milestone providers of the project that holds a working directory. `default`
 * and `supabase` mean Supabase, `local` the project's local folder. Provider objects are reused
 * while the config stays the same, so their caches and locks survive between calls.
 */
export function createStoreResolver(
  options: {
    readonly session?: () => string | undefined;
    readonly env?: NodeJS.ProcessEnv;
    readonly file?: string;
    readonly supabase?: SupabaseProviders;
    readonly hc?: (cwd: string) => RunHc;
  } = {},
): StoresOf {
  const locals = new Map<string, LocalProviders>();
  let supabase = options.supabase;

  const remote = (): SupabaseProviders => (supabase ??= createSupabaseProviders());
  const local = (config: AgentDataConfig): LocalProviders => {
    if (!config.local) throw new Error("The local provider needs a local folder in the config.");
    const key = `${config.local.folder}\u0000${config.local.taskPrefix}`;
    let providers = locals.get(key);
    if (!providers) {
      providers = createLocalProviders({
        folder: config.local.folder,
        taskPrefix: config.local.taskPrefix,
        ...(options.session ? { session: options.session } : {}),
      });
      locals.set(key, providers);
    }
    return providers;
  };

  const isLocal = (choice: ProviderChoice): boolean => choice === "local";

  /** The task provider the config chooses; `default` leaves task cards to the Linear extension. */
  const linears = new Map<string, TaskProvider>();
  const tasksFor = async (
    config: AgentDataConfig,
    cwd: string,
  ): Promise<TaskProvider | undefined> => {
    if (config.providers.tasks === "local") return local(config).tasks;
    if (config.providers.tasks !== "linear") return undefined;
    const binding = config.linearProject;
    const workspace = config.linear?.workspace ?? binding?.workspace;
    if (!workspace || (!config.linear && !binding)) return undefined;
    const operations = createLinearOperations({ workspace, cwd });
    const key = JSON.stringify([
      workspace,
      config.linear ? "team" : "project",
      config.linear?.team ?? binding?.project,
      cwd,
    ]);
    let provider = linears.get(key);
    if (!provider) {
      const linear = config.linear;
      let pending: Promise<TaskProvider> | undefined;
      const open = () => {
        pending ??= (async () =>
          new LinearTaskProvider({
            team: linear ? linear.team : await projectTeam(operations, binding?.project ?? ""),
            operations,
            ...(binding ? { project: binding.project } : {}),
          }))().catch((error: unknown) => {
          pending = undefined;
          throw error;
        });
        return pending;
      };
      provider = {
        get: async (...args) => (await open()).get(...args),
        create: async (...args) => (await open()).create(...args),
        update: async (...args) => (await open()).update(...args),
        list: async (...args) => (await open()).list(...args),
        search: async (...args) => (await open()).search(...args),
        comments: async (...args) => (await open()).comments(...args),
        addComment: async (...args) => (await open()).addComment(...args),
      };
      linears.set(key, provider);
    }
    return provider;
  };

  /** One for each folder and project, because the folder can decide which core `circus` asks. */
  const circuses = new Map<
    string,
    { readonly tasks: CircusTasks; readonly stores: TaskStateStores }
  >();
  const circusIn = (cwd: string, project: string | undefined) => {
    const key = `${cwd}\u0000${project ?? ""}`;
    let circus = circuses.get(key);
    if (!circus) {
      const tasks = new CircusTasks((options.hc ?? hcIn)(cwd), project);
      const stores = {
        key: "circus",
        state: createCircusState(tasks),
        milestones: createCircusMilestones(tasks),
        tasks: createCircusCards(tasks),
      };
      circus = { tasks, stores };
      circuses.set(key, circus);
    }
    return circus;
  };

  return async (cwd, task) => {
    const config = await resolveConfig(cwd, {
      ...(options.file ? { file: options.file } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    if (await usesCircusTasks(options.file ?? configPath(options.env))) {
      const { tasks, stores } = circusIn(cwd, config.linearProject?.project);
      if (task === undefined ? await tasks.isHome() : await tasks.has(task)) return stores;
    }
    const { state, milestones, tasks } = config.providers;
    const folder = config.local?.folder ?? "";
    const provider = await tasksFor(config, cwd);
    return {
      key: JSON.stringify([
        tasks,
        state,
        milestones,
        folder,
        config.linear?.workspace ?? config.linearProject?.workspace ?? "",
        config.linear ? "team" : "project",
        config.linear?.team ?? config.linearProject?.project ?? "",
      ]),
      state: isLocal(state) ? local(config).state : remote().state,
      milestones: isLocal(milestones) ? local(config).milestones : remote().milestones,
      ...(provider ? { tasks: provider } : {}),
    };
  };
}
