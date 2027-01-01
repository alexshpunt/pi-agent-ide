import { hasFormatters, registerTools } from "#src/toolchain/registry.ts";

import { DiagnosticStore } from "#src/core/diagnostic-store.ts";

import type {
  IdeDiagnosticSource,
  IdeDiagnosticFileReader,
  IdePlugin,
  IdePluginApi,
} from "#src/api/plugin-protocol.ts";
import type { IdeTool } from "#src/toolchain/types.ts";

export interface IdeCore {
  readonly diagnostics: DiagnosticStore;
  registerPlugin(plugin: IdePlugin): Promise<void>;
  waitForPendingPlugins(): Promise<void>;
  /** What happens with a changed file, for the model. Undefined without a formatter and checks. */
  explainEdits(): string | undefined;
}

export function createIdeCore(): IdeCore {
  const plugins = new Map<string, Promise<void>>();
  const diagnosticSources: IdeDiagnosticSource[] = [];

  const diagnosticReaders: IdeDiagnosticFileReader[] = [];
  const diagnostics = new DiagnosticStore(diagnosticSources, { readers: diagnosticReaders });
  let queue = Promise.resolve();

  return {
    diagnostics,
    registerPlugin(plugin): Promise<void> {
      if (plugin.id.trim().length === 0) {
        return Promise.reject(new Error("Plugin ID must not be empty"));
      }

      const existing = plugins.get(plugin.id);

      if (existing !== undefined) {
        return existing;
      }

      const ready = queue.then(async () => {
        const tools: IdeTool[] = [];
        const incomingDiagnosticSources: IdeDiagnosticSource[] = [];
        const incomingReaders: IdeDiagnosticFileReader[] = [];
        let isOpen = true;
        const api: IdePluginApi = {
          addTool(tool): void {
            if (!isOpen) {
              throw new Error(`Plugin ${plugin.id} setup is already complete`);
            }

            assertIdeTool(tool);
            tools.push(tool);
          },
          addDiagnosticSource(source): void {
            if (!isOpen) {
              throw new Error(`Plugin ${plugin.id} setup is already complete`);
            }

            assertDiagnosticSource(source);
            incomingDiagnosticSources.push(source);
          },
          addDiagnosticFileReader(reader): void {
            if (!isOpen) throw new Error(`Plugin ${plugin.id} setup is already complete`);
            if (!reader.id.trim() || typeof reader.readText !== "function")
              throw new TypeError("Invalid diagnostic file reader");
            incomingReaders.push(reader);
          },
          readDiagnostics(filePath, context) {
            return diagnostics.read(filePath, context);
          },
        };

        try {
          await plugin.setup(api);
        } catch (error) {
          isOpen = false;
          throw error;
        }

        isOpen = false;
        assertUniqueDiagnosticSources(diagnosticSources, incomingDiagnosticSources);
        const readerIds = new Set(diagnosticReaders.map((reader) => reader.id));
        for (const reader of incomingReaders) {
          if (readerIds.has(reader.id))
            throw new Error(`Diagnostic file reader ${reader.id} is already registered`);
          readerIds.add(reader.id);
        }
        registerTools(tools);
        diagnosticSources.push(...incomingDiagnosticSources);
        diagnosticReaders.push(...incomingReaders);
      });
      plugins.set(plugin.id, ready);
      queue = ready.catch(() => {});
      void ready.catch(() => {
        plugins.delete(plugin.id);
        return;
      });
      return ready;
    },
    async waitForPendingPlugins(): Promise<void> {
      await Promise.all(plugins.values());
    },
    explainEdits() {
      const sentences = [
        ...(hasFormatters()
          ? ["After the script, the formatter of the project runs on the changed files."]
          : []),
        ...(diagnosticSources.length > 0
          ? ["New errors in the code come in this result or later."]
          : []),
      ];
      return sentences.length === 0 ? undefined : sentences.join(" ");
    },
  };
}

function assertUniqueDiagnosticSources(
  registered: readonly IdeDiagnosticSource[],
  incoming: readonly IdeDiagnosticSource[],
): void {
  const ids = new Set(registered.map((source) => source.id));

  for (const source of incoming) {
    if (ids.has(source.id)) {
      throw new Error(`Diagnostic source ${source.id} is already registered`);
    }

    ids.add(source.id);
  }
}

function assertIdeTool(value: unknown): asserts value is IdeTool {
  if (!isRecord(value)) {
    throw new TypeError("IDE tool must be an object");
  }

  const kind = value.kind;
  const execute =
    kind === "compiler"
      ? value.compile
      : kind === "formatter"
        ? value.format
        : kind === "linter"
          ? value.lint
          : undefined;

  if (
    execute === undefined ||
    typeof execute !== "function" ||
    typeof value.detect !== "function" ||
    typeof value.name !== "string" ||
    value.name.trim().length === 0 ||
    typeof value.priority !== "number" ||
    !Number.isFinite(value.priority) ||
    !Array.isArray(value.extensions) ||
    value.extensions.length === 0 ||
    value.extensions.some((extension) => typeof extension !== "string" || extension.length === 0)
  ) {
    throw new TypeError("Invalid pi-agent-ide tool contribution");
  }
}

function assertDiagnosticSource(value: unknown): asserts value is IdeDiagnosticSource {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    value.id.trim().length === 0 ||
    typeof value.diagnose !== "function"
  ) {
    throw new TypeError("Invalid pi-agent-ide diagnostic source contribution");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
