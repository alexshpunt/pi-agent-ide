import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerIdeCore from "agent-ide-axi/core/extension";

import registerCodeReview from "#src/code-review/extension.ts";
import { registerDiagnosticEntryRenderer } from "./diagnostic-entry.ts";

export default async function registerPiAgentIde(pi: ExtensionAPI): Promise<void> {
  registerDiagnosticEntryRenderer(pi);
  await registerIdeCore(pi);
  await registerCodeReview(pi);
}
