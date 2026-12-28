import {
  createCodemodeExtension,
  type ExtensionAPI,
  type ToolDefinition,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";

export const CODEMODE = "codemode";

/** Scripts change files with `edit`. These remain for terminals, debuggers and other resources. */
const RESOURCE_EDITORS = ["write", "replace", "insert", "delete", "copy", "move"];
/** Each script function describes itself in the prompt. */
const NOT_DECLARED = new Set([...RESOURCE_EDITORS, "read", "bash", "powershell", "tmux"]);

export function isIdeTool(tool: Pick<ToolInfo, "namespace">): boolean {
  return tool.namespace?.name.startsWith("ide_") === true;
}

/**
 * Leaves the tool active and callable from scripts, and hides it from the model while Codemode is
 * declared. Pi's own `codemode.mode: "only"` would also hide the tools of other extensions.
 */
export function throughCodemode<
  T extends Pick<ToolDefinition, "name"> & { prepareLoadout?: ToolDefinition["prepareLoadout"] },
>(definition: T): T {
  const prepareLoadout: ToolDefinition["prepareLoadout"] = (loadout) => {
    const changes = definition.prepareLoadout?.(loadout);
    if (!loadout.declared.some(({ name }) => name === CODEMODE)) return changes;
    return {
      ...changes,
      hiddenDeclarations: [...(changes?.hiddenDeclarations ?? []), definition.name],
    };
  };
  // Descriptors keep lazily built descriptions and parameters live.
  return Object.defineProperties({} as T, {
    ...Object.getOwnPropertyDescriptors(definition),
    prepareLoadout: { value: prepareLoadout, enumerable: true, configurable: true, writable: true },
  });
}

type SectionWriter = (event: {
  systemPromptOptions: { sections: Record<string, string> };
}) => unknown;

function isSectionWriter(handler: unknown): handler is SectionWriter {
  return typeof handler === "function";
}

/**
 * The declarations of the hidden IDE tools, as Pi writes them in its own `only` mode. Returns an
 * empty string when Codemode is not active, or when Pi already lists every tool itself.
 */
export function createIdeScriptCatalog(pi: ExtensionAPI): () => string {
  const ideTools = () =>
    pi
      .getAllTools()
      .filter((tool) => tool.name === CODEMODE || (isIdeTool(tool) && tool.exposure === "direct"))
      .map((tool) =>
        NOT_DECLARED.has(tool.name) ? { ...tool, exposure: "codemode" as const } : tool,
      );
  let write: SectionWriter | undefined;
  // Pi exports the extension and not the function that writes the section. Nothing is registered.
  const host = {
    ...pi,
    getAllTools: ideTools,
    getPendingNamespaces: () => [],
    registerTool: () => {},
    on: (event: string, handler: unknown) => {
      if (event === "before_agent_start" && isSectionWriter(handler)) write = handler;
      return () => {};
    },
  };
  void createCodemodeExtension({ mode: "only", inlineBudget: 0 })(host);

  return () => {
    if (pi.getSettings().codemode?.mode === "only") return "";
    const sections: Record<string, string> = {};
    write?.({ systemPromptOptions: { sections } });
    return sections[CODEMODE] ?? "";
  };
}
