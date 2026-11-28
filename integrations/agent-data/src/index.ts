import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTaskState } from "#agent-data/task-state/extension.ts";

/**
 * The agent data integration. It defines the provider interfaces, the per-project config and the
 * local Markdown provider as library code (`src/providers.ts`, `src/config.ts`, `src/resolve.ts`,
 * `src/local`), and registers the `task://` resources for task state sections and milestones on
 * the providers the config chooses: Supabase (the default) or the local folder
 * (`src/task-state`, `src/supabase`). The extension loads without Linear, Supabase or any config;
 * the resources then report `TASK_MEMORY_NOT_CONFIGURED` until a provider is set up.
 */
export default async function agentData(pi: ExtensionAPI): Promise<void> {
  await registerTaskState(pi);
}
