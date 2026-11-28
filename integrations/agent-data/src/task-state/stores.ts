import { type AgentDataConfig, type ProviderChoice, resolveConfig } from "#agent-data/config.ts";
import { createLocalProviders, type LocalProviders } from "#agent-data/local/index.ts";
import { createLinearOperations } from "#agent-data/linear/operations.ts";
import { LinearTaskProvider } from "#agent-data/linear/provider.ts";
import type { TaskProvider } from "#agent-data/providers.ts";
import { createSupabaseProviders, type SupabaseProviders } from "#agent-data/supabase/provider.ts";
import type { TaskStateStores } from "./service.ts";

/** How long a resolved project config is reused; the file is re-read after that. */
const CONFIG_TTL_MS = 2000;

interface CachedConfig {
  readonly config: AgentDataConfig;
  readonly expires: number;
}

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
  } = {},
): (cwd: string) => Promise<TaskStateStores> {
  const configs = new Map<string, CachedConfig>();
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

  async function configFor(cwd: string): Promise<AgentDataConfig> {
    const cached = configs.get(cwd);
    if (cached && cached.expires > Date.now()) return cached.config;
    const config = await resolveConfig(cwd, {
      ...(options.file ? { file: options.file } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    configs.set(cwd, { config, expires: Date.now() + CONFIG_TTL_MS });
    return config;
  }

  const isLocal = (choice: ProviderChoice): boolean => choice === "local";

  /** The task provider the config chooses; `default` leaves task cards to the Linear extension. */
  const linears = new Map<string, TaskProvider>();
  const tasksFor = (config: AgentDataConfig, cwd: string): TaskProvider | undefined => {
    if (config.providers.tasks === "local") return local(config).tasks;
    if (config.providers.tasks !== "linear" || !config.linear) return undefined;
    const key = `${config.linear.workspace}\u0000${config.linear.team}\u0000${cwd}`;
    let provider = linears.get(key);
    if (!provider) {
      provider = new LinearTaskProvider({
        team: config.linear.team,
        operations: createLinearOperations({ workspace: config.linear.workspace, cwd }),
      });
      linears.set(key, provider);
    }
    return provider;
  };

  return async (cwd) => {
    const config = await configFor(cwd);
    const { state, milestones, tasks } = config.providers;
    const folder = config.local?.folder ?? "";
    const provider = tasksFor(config, cwd);
    return {
      key: `${tasks}/${state}/${milestones}/${folder}/${config.linear?.workspace ?? ""}`,
      state: isLocal(state) ? local(config).state : remote().state,
      milestones: isLocal(milestones) ? local(config).milestones : remote().milestones,
      ...(provider ? { tasks: provider } : {}),
    };
  };
}
