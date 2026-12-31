import { readFile } from "node:fs/promises";
import path from "node:path";
import { connectAgentDocumentation } from "pi-agent-ide/api/documentation";
import { connectBeforeEditHook } from "pi-agent-ide/api/hooks";
import { ResourceError } from "pi-agent-ide/api/resource";
import { type Host, registerSource } from "pi-agent-ide/api/source";
import { AgentDataError } from "#agent-data/errors.ts";
import { MemoryError, SCHEME } from "./address.ts";
import type { MemoryDomain } from "./domain.ts";
import { fileAccessDenial } from "./guard.ts";

const HELP = `memory:// gives the records that all chats of the user share.

memory://                      the catalogs and the form of a record
memory://technology            the records of a catalog, each one with its address and summary
memory://technology/pi         a record
memory://technology/_catalog   what belongs into the catalog
memory://?query=words          all records with the words, as address:line:text. memory://technology?query=words also works

read, edit and write work with the records. docs:memory tells more.
`;

/** The memory of the session: its domain and the folder that holds its records. */
export interface OpenMemory {
  readonly domain: MemoryDomain;
  /** The real path of the folder with the records, when they are files; the file-tool guard watches it. */
  readonly root: string | undefined;
}

/**
 * Adds the `memory://` addresses: the records of the store of the session, with one commit in Git
 * for each change. File tools may not change the store directly. `getMemory` returns the memory of
 * the session or undefined. `isOn` tells whether the project has a memory: without one, the description
 * of `read` does not name the addresses.
 */
export async function installMemorySource(
  host: Host,
  getMemory: () => OpenMemory | undefined,
  isOn: () => boolean = () => getMemory() !== undefined,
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
  connectAgentDocumentation(host, [
    {
      id: "memory",
      description:
        "The user's memory store: memory:// addresses, the record format, how changes are committed and the error codes.",
      markdown: guide,
    },
  ]);

  await connectBeforeEditHook(host, {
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

  await registerSource(host, {
    scheme: SCHEME,
    get example() {
      return isOn() ? "memory://technology/pi" : undefined;
    },
    help: HELP,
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
  if (error instanceof AgentDataError && error.advice !== undefined)
    return failure(new MemoryError("MEMORY_REFUSED", source, error.advice, error.effect), source);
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
    'Memory is not enabled for this project. Set providers.memory to "circus" or "local" in pi-agent-data.json, or list the store in pi-agent-memory.json.',
  );
}
