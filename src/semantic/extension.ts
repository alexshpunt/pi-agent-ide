import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writePromptSection } from "#src/api/documentation.ts";
import { connectTipProvider, TIP_API_VERSION, TIP_PROTOCOL } from "#src/api/tips.ts";
import { setSemanticSearchDirectory } from "#src/plugins/pi-agent-ide-terminal/src/search-programs.ts";
import { semanticEngine, type SemanticEngine } from "./engine.ts";

/** A program that searches the index of one project. */
export interface SemanticBackend {
  readonly name: string;
  /** What an agent writes before the quoted query. */
  readonly command: string;
  /** The folder with the program, or undefined when this project has no usable index. */
  programDirectory(cwd: string): Promise<string | undefined>;
  index(
    cwd: string,
    signal: AbortSignal | undefined,
    onProgress: (message: string) => void,
  ): Promise<void>;
}

/** The settings menu emits this after saving and waits for registered refreshes. */
export const SEMANTIC_SETTINGS_CHANGED_EVENT = "pi-agent-ide/semantic/settings-changed/v1";
export type SemanticSettingsChanged = {
  cwd: string;
  waitUntil(promise: Promise<void>): void;
};

/** `/semantic-index`, and the search program in the `PATH` of Bash when the project has an index. */
export function createSemanticExtension(
  backends: Record<SemanticEngine, SemanticBackend>,
  selectedEngine: (cwd: string) => Promise<string | undefined>,
) {
  return async function registerSemanticSearch(pi: ExtensionAPI): Promise<void> {
    const select = async (cwd: string) => backends[semanticEngine(await selectedEngine(cwd))];
    let refreshVersion = 0;
    /** The selected backend when this project has an index for it. */
    const refresh = async (cwd: string): Promise<SemanticBackend | undefined> => {
      const version = ++refreshVersion;
      let backend: SemanticBackend | undefined;
      let directory: string | undefined;
      try {
        backend = await select(cwd);
        directory = await backend.programDirectory(cwd);
      } catch {
        /* An optional program must not block the IDE. */
      }
      if (version === refreshVersion) setSemanticSearchDirectory(directory);
      return directory === undefined ? undefined : backend;
    };
    const unsubscribeSettings = pi.events.on(SEMANTIC_SETTINGS_CHANGED_EVENT, (data) => {
      const change = data as SemanticSettingsChanged;
      change.waitUntil(refresh(change.cwd).then(() => {}));
    });
    pi.on("session_shutdown", () => {
      refreshVersion++;
      setSemanticSearchDirectory(undefined);
      unsubscribeSettings();
    });
    await connectTipProvider(pi, {
      protocol: TIP_PROTOCOL,
      apiVersion: TIP_API_VERSION,
      id: "semantic-search",
      async getTip(context) {
        if (context.mode !== "tui" || !context.hasUI) return undefined;
        try {
          const backend = await select(context.cwd);
          if ((await backend.programDirectory(context.cwd)) !== undefined) return undefined;
        } catch {
          return undefined;
        }
        return {
          id: "semantic-search-v1",
          scope: "project",
          title: "Optional semantic code search",
          body: "Run /semantic-index to enable code search by meaning in this project. The first index downloads tools and a model and can take several minutes.",
        };
      },
    });
    pi.registerCommand("semantic-index", {
      description: "Prepare the selected engine and index this project for semantic code search",
      async handler(args, context) {
        if (args.trim()) {
          context.ui.notify("Usage: /semantic-index", "warning");
          return;
        }
        try {
          const backend = await select(context.cwd);
          context.ui.notify(
            `Preparing the ${backend.name} semantic search index. This can take several minutes.`,
            "info",
          );
          await backend.index(context.cwd, context.signal, (message) => {
            context.ui.notify(message.trim(), "info");
          });
          if ((await refresh(context.cwd)) === undefined)
            throw new Error("The completed index is not usable.");
          context.ui.notify(`${backend.name} semantic search index is ready.`, "info");
        } catch (error) {
          await refresh(context.cwd);
          context.ui.notify(
            `Semantic indexing failed: ${error instanceof Error ? error.message : String(error)}`,
            "error",
          );
        }
      },
    });
    pi.on("before_agent_start", async (event, context) => {
      const backend = await refresh(context.cwd);
      if (backend === undefined) return;
      writePromptSection(
        event.systemPromptOptions,
        "semantic_search",
        `This project has an index for search by meaning. In Bash: ${backend.command} "what the code does"`,
      );
    });
  };
}
