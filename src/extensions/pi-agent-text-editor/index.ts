import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerTextEditorCore from "pi-agent-text-editor/core";
import { registerOperationApproval } from "pi-agent-tool-ui/operation-approval";

import { hostWithDrawing } from "#src/extensions/drawing.ts";
import { editDrawing } from "./edit-drawing.ts";

export default async function registerTextEditor(pi: ExtensionAPI): Promise<void> {
  registerOperationApproval(pi);
  await registerTextEditorCore(hostWithDrawing(pi, editDrawing(pi.events)));
}
