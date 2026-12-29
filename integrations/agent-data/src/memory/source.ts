import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAgentDocumentation } from "pi-agent-ide/api/documentation";
import { connectBeforeEditHook } from "pi-agent-ide/api/hooks";
import { ResourceError } from "pi-agent-ide/api/resource";
import { registerSource } from "pi-agent-ide/api/source";
import { MemoryError, SCHEME } from "./address.ts";
import type { MemoryDomain } from "./domain.ts";
import { fileAccessDenial } from "./guard.ts";

/** The memory of the session: its domain and the folder that holds its records. */
export interface OpenMemory {
  readonly domain: MemoryDomain;
  /** The real path of the folder with the records, when they are files; the file-tool guard watches it. */
  readonly root: string | undefined;
}

/**
 * Adds the `memory://` addresses: the records of the store of the session, with one commit in Git
 * for each change. File tools may not change the store directly. `getMemory` returns the memory of
 * the session or undefined.
 */
export async function installMemorySource(
  pi: ExtensionAPI,
  getMemory: () => OpenMemory | undefined,
): Promise<void> {
  /** Runs a call on the store, with failures whose code and address are safe to show. */
  const answer = async <T>(
    source: string,
    run: (domain: MemoryDomain) => Promise<T>,
  ): Promise<T> => {
    try {
      const memory = getMemory();
      if (memory === undefined) throw disabled(source);
      return await run(memory.domain);
    } catch (error) {
      throw failure(error, source);
    }
  };

  const guide = await readFile(
    path.join(path.dirname(path.dirname(import.meta.dirname)), "docs", "memory.md"),
    "utf8",
  );
  connectAgentDocumentation(pi, [
    {
      id: "memory",
      description:
        "The user's memory store: memory:// addresses, the record format, how changes are committed and the error codes.",
      markdown: guide,
    },
  ]);

  await connectBeforeEditHook(pi, {
    pathsOnly: true,
    id: "pi-agent-data-memory-files",
    run(event) {
      const root = getMemory()?.root;
      if (!root) return { decision: "allow" };
      for (const resource of event.resources) {
        const reason = fileAccessDenial(root, resource.resourceSource, event.cwd);
        if (reason) return { decision: "deny", reason };
      }
      return { decision: "allow" };
    },
  });

  await registerSource(pi, {
    scheme: SCHEME,
    example: "memory://technology/pi",
    read: (source) =>
      answer(source, async (domain) => (await domain.read(source, { observe: true })).text),
    write: (source, text, before) =>
      answer(source, async (domain) => {
        if (before === undefined) {
          const saved = await domain.write(source, text);
          return saved.created === true ? saved.source : undefined;
        }
        const current = await domain.read(source);
        if (current.text !== before || current.version === undefined)
          throw new MemoryError(
            "MEMORY_CONFLICT",
            source,
            `${source} changed after you read it. Read it again.`,
          );
        await domain.edit(source, text, current.version);
        return undefined;
      }),
  });
}

/** Convert a failure to a ResourceError whose code and source are safe to show, keeping the fix hint. */
function failure(error: unknown, source: string): unknown {
  if (error instanceof ResourceError) return error;
  if (error instanceof Error && error.name === "AbortError") return error;
  return error instanceof MemoryError
    ? new ResourceError(error.code, error.source || source, error.effect, {
        metadata: { providerReason: error.message.slice(0, 500) },
      })
    : new ResourceError("MEMORY_FAILED", source, "unknown");
}

function disabled(source: string): MemoryError {
  return new MemoryError(
    "MEMORY_DISABLED",
    source,
    'Memory is not enabled for this project. Set providers.memory to "local" in pi-agent-data.json, or list the store in pi-agent-memory.json.',
  );
}
