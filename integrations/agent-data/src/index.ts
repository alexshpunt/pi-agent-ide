import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * The agent data integration. This version defines the provider interfaces, the per-project
 * config and the local Markdown provider as library code (`src/providers.ts`, `src/config.ts`,
 * `src/resolve.ts`, `src/local`). It registers no tools, resources or hooks yet: `task://` and
 * `memory://` move onto the interfaces in later versions. The extension loads without Linear,
 * Supabase or any config.
 */
export default function agentData(_pi: ExtensionAPI): void {}
