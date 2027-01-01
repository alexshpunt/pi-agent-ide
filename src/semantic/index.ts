import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readAgentIdeSetting } from "#src/api/settings.ts";
import { indexProject, inspectProject } from "./colgrep.ts";
import { createSemanticExtension, type SemanticBackend } from "./extension.ts";
import { indexVeraProject, inspectVeraProject, writeVeraCommand } from "./vera.ts";

const colgrep: SemanticBackend = {
  name: "ColGREP",
  command: "colgrep",
  async programDirectory(cwd) {
    const { usable, executable } = await inspectProject(cwd);
    return usable && executable !== undefined ? path.dirname(executable) : undefined;
  },
  async index(cwd, signal, onProgress) {
    await indexProject(cwd, {
      signal,
      onProgress(message) {
        if (/^(?:Downloading|Indexing project with) ColGREP/u.test(message)) onProgress(message);
      },
    });
  },
};

const vera: SemanticBackend = {
  name: "Vera",
  command: "vera search",
  async programDirectory(cwd) {
    const { usable, executable } = await inspectVeraProject(cwd);
    return usable && executable !== undefined ? writeVeraCommand(executable) : undefined;
  },
  async index(cwd, signal, onProgress) {
    await indexVeraProject(cwd, {
      signal,
      onProgress(message) {
        if (
          /^(?:Downloading Vera|Preparing Vera local model|Indexing project with Vera)/u.test(
            message,
          )
        )
          onProgress(message);
      },
    });
  },
};

export default async function registerSemanticSearch(pi: ExtensionAPI): Promise<void> {
  await createSemanticExtension({ colgrep, vera }, async (cwd) => {
    const { value } = await readAgentIdeSetting(pi.events, "search.semantic.engine", cwd);
    if (typeof value !== "string") throw new Error("Invalid semantic search engine setting");
    return value;
  })(pi);
}
