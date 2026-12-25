import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installMemory } from "#agent-data/memory/extension.ts";
import { registerTaskBinding } from "#agent-data/task-binding/extension.ts";
import { registerTaskState } from "#agent-data/task-state/extension.ts";

/**
 * The agent data integration. It defines the provider interfaces, the per-project config and the
 * local Markdown provider as library code (`src/providers.ts`, `src/config.ts`, `src/resolve.ts`,
 * `src/local`), and serves two domains on the providers the config chooses:
 *
 * - the `task://` resources for task state sections and milestones (`src/task-state`,
 *   `src/supabase`): Supabase (the default) or the local folder;
 * - `memory://`, recall, the file-tool guard and the Notion mirror (`src/memory`).
 *
 * It also registers `bind_task` (`src/task-binding`): a session bound to a task gets the task's
 * card, State and latest milestones back after every compaction.
 *
 * The extension loads without Linear, Supabase or any config; the `task://` resources then report
 * `TASK_MEMORY_NOT_CONFIGURED` until a provider is set up, and a project without a memory store
 * gets no `memory://` content.
 */
export default async function agentData(pi: ExtensionAPI): Promise<void> {
  const state = await registerTaskState(pi);
  registerTaskBinding(pi, state);
  await installMemory(pi);
}
