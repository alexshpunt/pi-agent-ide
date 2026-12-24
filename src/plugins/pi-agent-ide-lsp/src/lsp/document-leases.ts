import { AsyncLocalStorage } from "node:async_hooks";

import type { KeptDocument, LspClient, ServerHold } from "./client.ts";
import { canKeep } from "./kept-documents.ts";
import { hasTypeScriptProjectQueries } from "./project.ts";

/**
 * How long the documents of a cut search stay open. A repeated call usually follows within seconds
 * of the answer, and the largest cold project load measured took 75 s. Longer would only keep a
 * server from idling and from being stopped under memory pressure.
 */
export const KEPT_DOCUMENTS_MS = 90_000;
/** Kept files read at once while bringing them up to date. */
const REFRESH_BATCH = 16;

/** What one operation keeps until it finishes: open documents and holds on shared servers. */
interface OperationScope {
  readonly documents: Map<LspClient, Map<string, KeptDocument>>;
  readonly holds: { readonly client: LspClient; readonly hold: ServerHold }[];
  /** Bringing the documents a cut search kept up to date, once per client. */
  readonly refreshed: Map<LspClient, Promise<void>>;
  keepDocuments: boolean;
  finished: boolean;
}

const operation = new AsyncLocalStorage<OperationScope>();

/**
 * Run one language-server operation. Documents opened during it stay open until it finishes,
 * then close unless another operation still uses them, or a later one should continue a cut
 * search (see keepDocumentsForRepeat). Shared servers it uses are not stopped for another
 * session until it finishes. Nested calls join the outer operation.
 */
export async function withLspDocuments<T>(run: () => Promise<T>): Promise<T> {
  if (operation.getStore() !== undefined) return run();
  const scope: OperationScope = {
    documents: new Map(),
    holds: [],
    refreshed: new Map(),
    keepDocuments: false,
    finished: false,
  };
  let succeeded = false;
  try {
    const result = await operation.run(scope, run);
    succeeded = true;
    return result;
  } finally {
    scope.finished = true;
    for (const [client, documents] of scope.documents) {
      if (succeeded && scope.keepDocuments && keeps(client))
        client.keepDocuments(documents, KEPT_DOCUMENTS_MS);
      else for (const { release } of documents.values()) release();
    }
    for (const { hold } of scope.holds) hold.release();
  }
}

/**
 * Only tsserver starts its project load over when the documents it loads are closed and opened
 * again. It also has no instance limit, so keeping them never holds a slot another session needs.
 */
function keeps(client: LspClient): boolean {
  return hasTypeScriptProjectQueries(client);
}

/**
 * Leave this operation's documents open for a while after it succeeds, so a search repeated after
 * it ran out of time goes on where the server is. True when there are documents to keep.
 */
export function keepDocumentsForRepeat(): boolean {
  const scope = operation.getStore();
  if (scope === undefined) return false;
  scope.keepDocuments = true;
  return [...scope.documents].some(
    ([client, documents]) =>
      keeps(client) && [...documents.values()].some(({ source }) => canKeep(source)),
  );
}

/**
 * Before an operation asks a server that kept documents, publish what changed in their files since
 * they were opened; a file that cannot be read any more closes. Their watchers publish changes as
 * they happen; this catches what a watcher has not delivered yet.
 */
export function refreshKeptDocuments(
  client: LspClient,
  read: (source: string) => Promise<string>,
  signal?: AbortSignal,
): Promise<void> {
  const refreshOne = async (uri: string, source: string) => {
    const text = await read(source).catch(() => {
      // A cancelled read says nothing about the file.
      signal?.throwIfAborted();
      return undefined;
    });
    // Another operation may have taken the document over, or the delay ended, meanwhile.
    if (!client.isKept(uri)) return;
    // The language is only used to open a document, and this one is open.
    if (text === undefined) client.releaseKeptDocuments(uri);
    else client.syncDocument(uri, text, "");
  };
  const refresh = async () => {
    const kept = client.keptDocuments;
    // Files of a remote workspace take a round trip each.
    for (let start = 0; start < kept.length; start += REFRESH_BATCH) {
      signal?.throwIfAborted();
      await Promise.all(
        kept.slice(start, start + REFRESH_BATCH).map(([uri, source]) => refreshOne(uri, source)),
      );
    }
  };
  const scope = operation.getStore();
  if (scope === undefined) return refresh();
  let refreshed = scope.refreshed.get(client);
  if (refreshed === undefined) scope.refreshed.set(client, (refreshed = refresh()));
  return refreshed;
}

/** Keep a document open for the current operation; outside an operation it stays open. */
export function retainForCurrentOperation(client: LspClient, uri: string, source: string): void {
  const scope = operation.getStore();
  if (scope === undefined) return;
  const documents = scope.documents.get(client) ?? new Map<string, KeptDocument>();
  scope.documents.set(client, documents);
  if (!documents.has(uri)) documents.set(uri, { source, release: client.retainDocument(uri) });
}

/**
 * Keep the client's shared server until the current operation ends; outside an operation nothing
 * is held. False: the server stopped before it could be held, so it must be started again.
 */
export async function holdForCurrentOperation(
  client: LspClient,
  signal?: AbortSignal,
): Promise<boolean> {
  const scope = operation.getStore();
  if (scope === undefined || !client.shared) return true;
  if (scope.holds.some((held) => held.client === client && held.hold.current())) return true;
  const hold = await client.hold(signal);
  if (hold === undefined) return false;
  if (scope.finished) hold.release();
  else scope.holds.push({ client, hold });
  return true;
}
