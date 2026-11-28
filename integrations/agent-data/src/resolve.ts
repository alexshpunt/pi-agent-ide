import { resolveConfig, type AgentDataConfig } from "#agent-data/config.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import type { AgentDataProviders } from "#agent-data/providers.ts";

/**
 * The local providers this integration supplies for a project. A domain whose config says
 * `default`, `linear` or `supabase` is absent here: the task-state stores build the Linear and
 * Supabase providers, and `default` leaves the domain to the extension that handles it today.
 */
export function providersFor(
  config: AgentDataConfig,
  options: { readonly session?: () => string | undefined } = {},
): AgentDataProviders {
  const { local, providers } = config;
  if (!local) return {};
  const all = createLocalProviders({
    folder: local.folder,
    taskPrefix: local.taskPrefix,
    ...(local.memoryFolder === undefined ? {} : { memoryFolder: local.memoryFolder }),
    ...(options.session ? { session: options.session } : {}),
  });
  return {
    ...(providers.tasks === "local" ? { tasks: all.tasks } : {}),
    ...(providers.state === "local" ? { state: all.state } : {}),
    ...(providers.milestones === "local" ? { milestones: all.milestones } : {}),
    ...(providers.memory === "local" ? { memory: all.memory } : {}),
  };
}

/** Resolve the project's config and its providers in one step. */
export async function resolveProviders(
  cwd: string,
  options: {
    readonly session?: () => string | undefined;
    readonly file?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{ readonly config: AgentDataConfig; readonly providers: AgentDataProviders }> {
  const config = await resolveConfig(cwd, {
    ...(options.file ? { file: options.file } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  return {
    config,
    providers: providersFor(config, options.session ? { session: options.session } : {}),
  };
}
