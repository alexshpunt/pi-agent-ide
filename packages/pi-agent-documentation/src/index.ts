import { readFile } from "node:fs/promises";
import path from "node:path";

import type { Host } from "agent-ide-host";

export { declarationText } from "./declaration-text.ts";

export const DOCUMENTATION_PROTOCOL = "pi-agent-ide-documentation" as const;
export const DOCUMENTATION_API_VERSION = 1 as const;
export const DOCUMENTATION_READY_EVENT = `${DOCUMENTATION_PROTOCOL}/core/ready` as const;
export const DOCUMENTATION_REGISTER_EVENT = `${DOCUMENTATION_PROTOCOL}/document/register` as const;

/** A packaged guide that an agent can read at `docs:<id>`. */
export interface AgentDocumentation {
  readonly id: string;
  readonly description: string;
  readonly markdown: string;
  /** @deprecated Has no effect: a guide never comes by itself. */
  readonly triggers?: unknown;
}

/** The parts of the system prompt options of `before_agent_start` that a section needs. */
export interface PromptOptions {
  sections: Record<string, string>;
  forceSystemPrompt?: string | undefined;
}

/**
 * Writes a section of the system prompt; an empty text removes it. When an earlier extension
 * returned a complete prompt, Pi sends that text and no sections, so the section goes there too.
 */
export function writePromptSection(options: PromptOptions, name: string, text: string): void {
  options.sections[name] = text;
  if (options.forceSystemPrompt === undefined || text === "") return;
  options.forceSystemPrompt += `\n\n<${name}>\n${text}\n</${name}>`;
}

/**
 * Create a guide loader that reads each guide once.
 *
 * Pi reuses a loaded extension factory when it replaces the session (resume, fork, switch). The
 * reused code must get the guides it was written with: re-reading them from disk can fail when the
 * package files changed meanwhile, as in a live checkout, and that failure drops every IDE tool.
 * A reload imports a new module instance, which reads the guides again.
 */
export function createPackagedAgentGuideLoader(
  readGuide: (id: string) => Promise<string>,
): (definition: Omit<AgentDocumentation, "markdown">) => Promise<AgentDocumentation> {
  const loaded = new Map<string, Promise<string>>();
  return async (definition) => {
    let markdown = loaded.get(definition.id);
    if (markdown === undefined) {
      markdown = readGuide(definition.id);
      loaded.set(definition.id, markdown);
      // A failed read is not kept, so the next registration tries again.
      markdown.catch(() => loaded.delete(definition.id));
    }
    return { ...definition, markdown: await markdown };
  };
}

/** Loads one Markdown guide shipped with the documentation protocol package. */
export const loadPackagedAgentGuide = createPackagedAgentGuideLoader(async (id) =>
  readFile(path.join(await findHostPackageRoot(), "docs", "agent-guides", `${id}.md`), "utf8"),
);

async function findHostPackageRoot(): Promise<string> {
  let current = import.meta.dirname;
  for (;;) {
    const manifest = path.join(current, "package.json");
    try {
      const parsed = JSON.parse(await readFile(manifest, "utf8")) as { readonly name?: unknown };
      if (
        parsed.name === "pi-agent-ide" ||
        parsed.name === "agent-ide-axi" ||
        parsed.name === "@alexshpunt/agent-ide"
      )
        return current;
    } catch {
      // Continue to the parent when this directory has no readable package manifest.
    }
    const parent = path.dirname(current);
    if (parent === current) throw new Error("Cannot locate the pi-agent-ide package root");
    current = parent;
  }
}

/** Registers packaged agent documentation without depending on documentation-core load order. */
export function connectAgentDocumentation(
  pi: Host,
  documents: readonly AgentDocumentation[],
): void {
  const announce = (): void => pi.events.emit(DOCUMENTATION_REGISTER_EVENT, { documents });
  let unsubscribe = pi.events.on(DOCUMENTATION_READY_EVENT, () => {
    announce();
    unsubscribe();
  });
  pi.on("session_shutdown", unsubscribe);
  announce();
}
