import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectTextEditorPlugin } from "pi-agent-text-editor/api/connect-plugin";
import {
  TEXT_EDITOR_API_VERSION,
  TEXT_EDITOR_PROTOCOL,
} from "pi-agent-text-editor/api/plugin-protocol";

import { createEditRenderer, type ToolPresentation } from "./src/edit-renderer.ts";

const parsePresentation = (value: string | undefined): ToolPresentation =>
  value === "full" || value === "disabled" ? value : "compact";

export default async function registerTextEditorRenderer(
  pi: ExtensionAPI,
  context?: {
    readonly preferences: Readonly<Record<string, string>>;
    /** The name of a tool as the person sees it. */
    readonly toolName?: (name: string) => string;
  },
): Promise<void> {
  await connectTextEditorPlugin(pi, {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: "text-editor-renderer",
    setup(api) {
      api.setEditRenderer(
        createEditRenderer(
          () => parsePresentation(context?.preferences["ui.diffs"]),
          context?.toolName?.("edit") ?? "edit",
        ),
      );
    },
  });
}
