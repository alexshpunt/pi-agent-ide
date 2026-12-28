import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAgentDocumentation } from "pi-agent-ide/api/documentation";
import { connectBeforeDeleteHook, connectBeforeEditHook } from "pi-agent-ide/api/hooks";
import { connectReadPlugin, READ_API_VERSION, READ_PROTOCOL } from "pi-agent-ide/api/read";
import { ResourceError, type AgentContent } from "pi-agent-ide/api/resource";
import {
  connectSearchPlugin,
  SEARCH_API_VERSION,
  SEARCH_PROTOCOL,
  selectionData,
} from "pi-agent-ide/api/search";
import {
  connectTextEditorPlugin,
  TEXT_EDITOR_API_VERSION,
  TEXT_EDITOR_PROTOCOL,
} from "pi-agent-ide/api/text-editor";
import { MemoryError, isMemorySource } from "./address.ts";
import type {
  MemoryDomain,
  MemoryReadResult,
  MemorySaved,
  RecordTarget,
  SearchMatch,
  Target,
} from "./domain.ts";
import { fileAccessDenial } from "./guard.ts";

const SELECTORS = [
  "at",
  "from",
  "after",
  "through",
  "before",
  "targetAt",
  "targetFrom",
  "targetAfter",
  "targetThrough",
  "targetBefore",
];
const EDIT_TOOLS = new Set(["replace", "insert", "delete"]);
const GUIDE = "docs:memory";

interface SearchPayload {
  readonly source: string;
  readonly matches: SearchMatch[];
  readonly complete: boolean;
}

/** The memory of the session: its domain and the folder that holds its records. */
export interface OpenMemory {
  readonly domain: MemoryDomain;
  /** The real path of the folder with the records, when they are files; the file-tool guard watches it. */
  readonly root: string | undefined;
}

const textContent = (text: string): AgentContent => [{ type: "text", text }];

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const isWholeObjectCall = (input: Record<string, unknown>): boolean =>
  SELECTORS.every((key) => input[key] === undefined);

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

const commitNote = (saved: { readonly commit?: string }): string =>
  saved.commit ? `Committed ${saved.commit}.` : "No commit was made.";

/** The tool result of a semantic handler. */
function outcome(
  saved: MemorySaved,
  summary: string,
  extra: Record<string, unknown> = {},
): {
  source: string;
  summary: string;
  data: Record<string, unknown>;
  script: Record<string, unknown>;
} {
  return {
    source: saved.source,
    summary,
    data: {
      kind: "memory-record",
      effect: saved.unchanged ? "unchanged" : "applied",
      commit: saved.commit ?? null,
      ...extra,
    },
    script: { source: saved.source, commit: saved.commit ?? null },
  };
}

function readOnly(
  target: Exclude<Target, RecordTarget>,
  text: string,
): {
  source: string;
  read: () => Promise<AgentContent>;
  write: () => Promise<never>;
} {
  return {
    source: target.source,
    read: () => Promise.resolve(textContent(text)),
    write() {
      throw failure(
        new MemoryError(
          "MEMORY_READ_ONLY",
          target.source,
          target.kind === "store"
            ? "memory:// is the store index; it cannot be edited."
            : `${target.source} lists a catalog. Edit its description at ${target.source}/_catalog.`,
        ),
        target.source,
      );
    },
  };
}

/**
 * Add memory:// resources to Pi Agent IDE: read, search, write, edit, move and delete records of the
 * session's store, one commit per change in Git. File tools may not change the store directly.
 * `getMemory` returns the session's memory or undefined.
 */
export async function installMemoryResources(
  pi: ExtensionAPI,
  getMemory: () => OpenMemory | undefined,
): Promise<void> {
  /** Commit notes of resolver edits, by record address, until their tool result. */
  const pending = new Map<string, string[]>();
  const domain = (source: string): MemoryDomain => {
    const current = getMemory();
    if (!current) throw disabled(source);
    return current.domain;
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
      triggers: ["read", "write", "replace", "insert", "delete", "move", "search"].map((tool) => ({
        tool,
        resourcePrefixes: ["memory://"],
      })),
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
  await connectBeforeDeleteHook(pi, {
    id: "pi-agent-data-memory-files",
    run(event) {
      const root = getMemory()?.root;
      const reason = root ? fileAccessDenial(root, event.resolvedPath) : undefined;
      return reason ? { decision: "deny", reason } : { decision: "allow" };
    },
  });

  pi.on("tool_result", async (event) => {
    if (pending.size === 0) return undefined;
    const input = record(event.input);
    const notes: string[] = [];
    for (const value of [input.path, input.target]) {
      if (!isMemorySource(value)) continue;
      let source: string;
      try {
        source = (await getMemory()?.domain.target(value))?.source ?? "";
      } catch {
        continue;
      }
      notes.push(...(pending.get(source) ?? []));
      pending.delete(source);
    }
    // An edit addressed by an anchor or result names no memory:// path.
    if (notes.length === 0 && EDIT_TOOLS.has(event.toolName) && !isMemorySource(input.path)) {
      for (const list of pending.values()) notes.push(...list);
      pending.clear();
    }
    if (notes.length === 0) return undefined;
    return {
      content: [...event.content, { type: "text" as const, text: notes.join("\n") }],
      // Pi drops the value for scripts when a hook does not return it.
      structuredContent: event.structuredContent,
    };
  });

  await Promise.all([
    connectReadPlugin(pi, {
      protocol: READ_PROTOCOL,
      apiVersion: READ_API_VERSION,
      id: "memory",
      setup(api) {
        api.addResolver({
          priority: -200,
          resolver: {
            id: "memory",
            tryResolve(source) {
              // Serve the guide also where Pi Agent IDE's documentation module is disabled.
              if (source === GUIDE) {
                return Promise.resolve({
                  kind: "resolved" as const,
                  resource: {
                    source,
                    read: () => Promise.resolve(textContent(guide)),
                  },
                });
              }
              if (!isMemorySource(source)) return Promise.resolve({ kind: "not-handled" as const });
              return Promise.resolve({
                kind: "resolved" as const,
                resource: {
                  source,
                  async read() {
                    try {
                      const { text } = await domain(source).read(source, { observe: true });
                      return textContent(text);
                    } catch (error) {
                      throw failure(error, source);
                    }
                  },
                },
              });
            },
          },
        });
        api.describe({
          path: "memory:// — the user's memory store: memory:// lists catalogs, memory://<catalog> lists its records, memory://<catalog>/<name> is a record.",
        });
      },
    }),
    connectTextEditorPlugin(pi, {
      protocol: TEXT_EDITOR_PROTOCOL,
      apiVersion: TEXT_EDITOR_API_VERSION,
      id: "memory",
      setup(api) {
        api.addResolver({
          priority: -200,
          resolver: {
            id: "memory",
            async tryResolve(source) {
              if (!isMemorySource(source)) return { kind: "not-handled" as const };
              try {
                const memory = domain(source);
                // A missing record resolves as empty text, so write can create it.
                const snapshot: MemoryReadResult = await memory
                  .read(source)
                  .catch(async (error: unknown) => {
                    const target = await memory.target(source);
                    if (
                      !(error instanceof MemoryError) ||
                      error.code !== "MEMORY_NOT_FOUND" ||
                      target.kind !== "record"
                    ) {
                      throw error;
                    }
                    return { target, text: "" };
                  });
                if (snapshot.target.kind !== "record") {
                  return {
                    kind: "resolved" as const,
                    resource: readOnly(snapshot.target, snapshot.text),
                  };
                }
                let { text, version } = snapshot;
                const canonical = snapshot.target.source;
                return {
                  kind: "resolved" as const,
                  resource: {
                    source: canonical,
                    get sourceBytes() {
                      return Buffer.from(text, "utf8");
                    },
                    read: () => Promise.resolve(textContent(text)),
                    async write(blocks: readonly { type: string; text?: string }[]) {
                      const [block] = blocks;
                      if (blocks.length !== 1 || block.type !== "text") {
                        throw failure(
                          new MemoryError("MEMORY_TEXT_REQUIRED", canonical, "Records are text."),
                          canonical,
                        );
                      }
                      const next = block.text ?? "";
                      try {
                        const saved =
                          version === undefined
                            ? await memory.write(canonical, next)
                            : await memory.edit(canonical, next, version);
                        text = next;
                        version = saved.version;
                        if (saved.commit) {
                          pending.set(canonical, [
                            ...(pending.get(canonical) ?? []),
                            commitNote(saved),
                          ]);
                        }
                      } catch (error) {
                        throw failure(error, canonical);
                      }
                    },
                  },
                };
              } catch (error) {
                return { kind: "failed" as const, error: failure(error, source) };
              }
            },
          },
        });

        api.tool("write").addSemanticHandler({
          matches: (value) => isMemorySource(record(value).path),
          async execute(_context, value) {
            const input = record(value);
            const source = input.path as string;
            try {
              if (typeof input.content !== "string" || input.image !== undefined) {
                throw new MemoryError(
                  "MEMORY_TEXT_REQUIRED",
                  source,
                  "Write the whole record text as content.",
                );
              }
              const saved = await domain(source).write(source, input.content);
              const summary = saved.unchanged
                ? `${saved.source} already has this text.`
                : `${saved.created ? "Created" : "Replaced"} ${saved.source}. ${commitNote(saved)}`;
              return outcome(saved, summary);
            } catch (error) {
              throw failure(error, source);
            }
          },
        });

        api.tool("delete").addSemanticHandler({
          matches: (value) =>
            isMemorySource(record(value).path) && isWholeObjectCall(record(value)),
          async execute(_context, value) {
            const source = record(value).path as string;
            try {
              const removed = await domain(source).remove(source);
              return outcome(removed, `Deleted ${removed.source}. ${commitNote(removed)}`, {
                deleted: true,
              });
            } catch (error) {
              throw failure(error, source);
            }
          },
        });

        for (const tool of ["move", "copy"] as const) {
          api.tool(tool).addSemanticHandler({
            matches: (value) => {
              const input = record(value);
              return (
                isWholeObjectCall(input) &&
                (isMemorySource(input.path) || isMemorySource(input.target))
              );
            },
            async execute(_context, value) {
              const { path, target } = record(value);
              const source = isMemorySource(path) ? path : String(target);
              try {
                if (tool === "copy") {
                  throw new MemoryError(
                    "MEMORY_COPY_UNSUPPORTED",
                    source,
                    "Read the record and write a new one instead of copying it.",
                  );
                }
                if (!isMemorySource(path) || !isMemorySource(target)) {
                  throw new MemoryError(
                    "MEMORY_MOVE_OUTSIDE",
                    source,
                    "Move records only between memory:// addresses.",
                  );
                }
                const moved = await domain(path).move(path, target);
                const summary = moved.unchanged
                  ? `${moved.source} is already there.`
                  : `Moved ${moved.from} to ${moved.source}. ${commitNote(moved)}`;
                return outcome(moved, summary);
              } catch (error) {
                throw failure(error, source);
              }
            },
          });
        }

        api.describe(
          "Edit memory://<catalog>/<name> records like files; each change is checked and saved. Read docs:memory before writing.",
        );
      },
    }),
    connectSearchPlugin(pi, {
      protocol: SEARCH_PROTOCOL,
      apiVersion: SEARCH_API_VERSION,
      id: "memory",
      setup(api) {
        api.addResolver({
          priority: -200,
          resolver: {
            id: "memory",
            readResources: (request) => (isMemorySource(request.path) ? [request.path] : []),
            async tryResolve(request) {
              if (!isMemorySource(request.path)) return { kind: "not-handled" as const };
              try {
                if (request.multiline) {
                  throw new MemoryError(
                    "MEMORY_SEARCH_MULTILINE",
                    request.path,
                    "Memory search matches within one line; omit multiline.",
                  );
                }
                const payload = await domain(request.path).search(request.path, request.query, {
                  caseSensitive: request.caseSensitive,
                  wholeWord: request.wholeWord,
                  limit: Math.min(request.limit ?? 50, 200),
                });
                return { kind: "resolved" as const, payload };
              } catch (error) {
                return { kind: "failed" as const, error: failure(error, request.path) };
              }
            },
            toScriptData: (payload) => {
              const { matches, complete } = payload as SearchPayload;
              return selectionData(matches, complete);
            },
            format(raw) {
              const payload = raw as SearchPayload;
              const lines = payload.matches.map(
                (match) => `${match.source}:${match.lineNumber}: ${match.lineText}`,
              );
              if (!payload.complete) {
                lines.push("More matches exist; narrow the query or raise limit.");
              }
              return {
                content: [{ type: "text" as const, text: lines.join("\n") || "No matches." }],
                details: { source: payload.source, payload: raw },
              };
            },
          },
        });
        api.describe(
          "Search memory:// for text in all records, memory://<catalog> for one catalog, or one record address.",
        );
      },
    }),
  ]);
}
