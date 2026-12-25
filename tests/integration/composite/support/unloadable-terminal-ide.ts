import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerIde from "#src/pi-agent-ide.ts";

/**
 * Pi Agent IDE whose Terminal module cannot load: registering its `bash` tool fails the way Node
 * fails when an installed package is missing.
 */
export default async function unloadableTerminalIde(pi: ExtensionAPI) {
  const registerTool: ExtensionAPI["registerTool"] = (definition) => {
    if (definition.name === "bash")
      throw Object.assign(
        new Error("Cannot find package 'fixture-dependency' imported from test"),
        {
          code: "ERR_MODULE_NOT_FOUND",
        },
      );
    pi.registerTool(definition);
  };
  await registerIde({ ...pi, registerTool });
}
