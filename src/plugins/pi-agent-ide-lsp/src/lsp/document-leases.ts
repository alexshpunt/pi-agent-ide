import { AsyncLocalStorage } from "node:async_hooks";

import type { LspClient, ServerHold } from "./client.ts";

/** What one operation keeps until it finishes: open documents and holds on shared servers. */
interface OperationScope {
  readonly documents: Map<LspClient, Map<string, () => void>>;
  readonly holds: { readonly client: LspClient; readonly hold: ServerHold }[];
  finished: boolean;
}

const operation = new AsyncLocalStorage<OperationScope>();

/**
 * Run one language-server operation. Documents opened during it stay open until it finishes,
 * then close unless another operation still uses them. Shared servers it uses are not stopped
 * for another session until it finishes. Nested calls join the outer operation.
 */
export async function withLspDocuments<T>(run: () => Promise<T>): Promise<T> {
  if (operation.getStore() !== undefined) return run();
  const scope: OperationScope = { documents: new Map(), holds: [], finished: false };
  try {
    return await operation.run(scope, run);
  } finally {
    scope.finished = true;
    for (const releases of scope.documents.values()) {
      for (const release of releases.values()) release();
    }
    for (const { hold } of scope.holds) hold.release();
  }
}

/** Keep a document open for the current operation; outside an operation it stays open. */
export function retainForCurrentOperation(client: LspClient, uri: string): void {
  const scope = operation.getStore();
  if (scope === undefined) return;
  const releases = scope.documents.get(client) ?? new Map<string, () => void>();
  scope.documents.set(client, releases);
  if (!releases.has(uri)) releases.set(uri, client.retainDocument(uri));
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
