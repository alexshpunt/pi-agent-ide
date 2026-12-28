import { connectTextEditorPlugin } from "pi-agent-text-editor/api/connect-plugin";
import {
  TEXT_EDITOR_API_VERSION,
  TEXT_EDITOR_PROTOCOL,
  type TextEditorPlugin,
} from "pi-agent-text-editor/api/plugin-protocol";

import { createMutationAnimationPressure } from "./src/animation-pressure.ts";
import { registerMutationRenderers } from "./src/renderer.ts";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function parsePresentation(value: string | undefined): "full" | "compact" | "disabled" {
  return value === "full" || value === "disabled" ? value : "compact";
}
export default async function registerTextEditorRenderer(
  pi: ExtensionAPI,
  context?: {
    readonly preferences: Readonly<Record<string, string>>;
    /** Adapt visible tool identity without replacing the stateful mutation renderer. */
    readonly toolName?: (name: string) => string;
    readonly animationsEnabled?: () => boolean;
  },
): Promise<void> {
  const diffPresentation = () => parsePresentation(context?.preferences["ui.diffs"]);
  const animationPressure = createMutationAnimationPressure(pi);
  let animationsEnabled = pi.getFlag("pi-agent-ide-no-animations") !== true;
  const refreshAnimations = () => {
    animationsEnabled = pi.getFlag("pi-agent-ide-no-animations") !== true;
  };
  pi.on("session_start", refreshAnimations);
  pi.on("before_agent_start", refreshAnimations);
  const plugin = {
    protocol: TEXT_EDITOR_PROTOCOL,
    apiVersion: TEXT_EDITOR_API_VERSION,
    id: "text-editor-renderer",
    setup(api) {
      registerMutationRenderers(
        api,
        animationPressure,
        // Completed panels can be redrawn after Pi has invalidated the extension API.
        () => context?.animationsEnabled?.() ?? animationsEnabled,
        diffPresentation,
        context?.toolName,
      );
    },
  } satisfies TextEditorPlugin;

  await connectTextEditorPlugin(pi, plugin);
}
