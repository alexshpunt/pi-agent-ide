import type { ExtensionAPI, ToolRenderers } from "@earendil-works/pi-coding-agent";
import type { Host } from "agent-ide-host";

/** The API of Pi as the host of a tool, which gets its look here: the logic has none. */
export function hostWithDrawing(
  pi: ExtensionAPI,
  renderers: ToolRenderers | ((toolName: string) => ToolRenderers),
): Host {
  return {
    ...pi,
    registerTool: (tool) => {
      pi.registerTool({
        ...tool,
        ...(typeof renderers === "function" ? renderers(tool.name) : renderers),
      });
    },
  };
}
