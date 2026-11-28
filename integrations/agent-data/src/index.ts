import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installMemory } from "#agent-data/memory/extension.ts";

/**
 * The agent data integration: provider interfaces, the per-project config, the local Markdown
 * provider (`src/providers.ts`, `src/config.ts`, `src/resolve.ts`, `src/local`) and the domains
 * built on them. Memory (`src/memory`) serves `memory://`, recall, the file-tool guard and the
 * Notion mirror. The extension loads without Linear, Supabase or any config; a project without a
 * memory store gets no `memory://` content.
 */
export default async function agentData(pi: ExtensionAPI): Promise<void> {
  await installMemory(pi);
}
