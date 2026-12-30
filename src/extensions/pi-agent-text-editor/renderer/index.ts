import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { provideEditRenderer } from "#src/extensions/pi-agent-text-editor/edit-drawing.ts";
import { createEditRenderer, type ToolPresentation } from "./edit-renderer.ts";

const parsePresentation = (value: string | undefined): ToolPresentation =>
  value === "full" || value === "disabled" ? value : "compact";

export default function registerTextEditorRenderer(
  pi: ExtensionAPI,
  context?: {
    readonly preferences: Readonly<Record<string, string>>;
    /** The name of a tool as the person sees it. */
    readonly toolName?: (name: string) => string;
  },
): void {
  const stop = provideEditRenderer(
    pi.events,
    createEditRenderer(
      () => parsePresentation(context?.preferences["ui.diffs"]),
      context?.toolName?.("edit") ?? "edit",
    ),
  );
  pi.on("session_shutdown", stop);
}
