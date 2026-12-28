import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerOperationApproval } from "pi-agent-tool-ui/operation-approval";

import registerTextEditorCore from "./src/core/extension.ts";

export default async function registerTextEditor(pi: ExtensionAPI): Promise<void> {
  registerOperationApproval(pi);
  await registerTextEditorCore(pi);
}
