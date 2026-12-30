import path from "node:path";
import { fileURLToPath } from "node:url";
import { sourceChanged } from "#src/lsp/servers/source-changes.ts";
import { requestRename, type LspWorkspaceEdit } from "#src/lsp/servers/rename.ts";
import type { LspClient } from "#src/lsp/servers/client.ts";
import type { LspManager } from "#src/lsp/servers/index.ts";
import type { LspPosition, LspTextEdit } from "#src/lsp/servers/types.ts";
import { documentUri } from "#src/lsp/servers/document-uri.ts";
import { assertLspLines } from "#src/lsp/servers/line-breaks.ts";
import { loadQueryProject } from "#src/lsp/servers/project.ts";
import {
  diagnosticErrors,
  textInRange,
  withoutCorrectedNames,
} from "#src/lsp/servers/corrected-names.ts";
import { clangCoverage, createClangReach, renameRefusal } from "#src/lsp/servers/clang-coverage.ts";

/** The identifier that contains `position`, or an empty string. */
export function identifierAt(content: string, position: LspPosition): string {
  const line = content.split("\n")[position.line] ?? "";
  for (const match of line.matchAll(/[\p{L}\p{N}_$]+/gu))
    if (match.index <= position.character && position.character < match.index + match[0].length)
      return match[0];
  return "";
}

function renameEntries(edit: LspWorkspaceEdit | null, client: LspClient) {
  if (edit === null)
    throw new Error(
      "The language server did not provide rename edits. No text fallback was applied.",
    );
  const entries = new Map(Object.entries(edit.changes ?? {}));
  for (const change of edit.documentChanges ?? []) {
    if (!("textDocument" in change) || !("edits" in change))
      throw new Error("Rename returned an unsupported file operation. No edits applied.");
    if (
      change.textDocument.version != null &&
      change.textDocument.version !== client.documentVersion(change.textDocument.uri)
    )
      throw new Error("Rename refers to an unavailable document revision. No edits applied.");
    if (entries.has(change.textDocument.uri))
      throw new Error("Rename returned duplicate document edits.");
    entries.set(change.textDocument.uri, change.edits);
  }
  return entries;
}

/** A symbol at a position of a document that is open on its server. */
export interface RenameTarget {
  readonly manager: LspManager;
  readonly client: LspClient;
  readonly uri: string;
  readonly source: string;
  /** The text of the document on the server. */
  readonly content: string;
  readonly position: LspPosition;
  /** The names of the symbol: as the server gives it and as the text has it. */
  readonly names: readonly [reported: string, written: string];
}

/** The edits of one file, for exactly this content of it. */
export interface RenamedFile {
  readonly source: string;
  readonly uri: string;
  readonly content: string;
  readonly edits: readonly LspTextEdit[];
}

/**
 * Asks for the edits of a rename and checks that they belong to the current text of every file
 * and that the server knows all places. Writes nothing.
 */
export async function renameSymbolAt(
  cwd: string,
  signal: AbortSignal | undefined,
  { manager, client, uri: targetUri, source, content, position, names: oldNames }: RenameTarget,
  newName: string,
): Promise<RenamedFile[]> {
  const fileOf = (uri: string) => (uri.startsWith("ssh://") ? uri : fileURLToPath(uri));
  const snapshots = new Map([
    [targetUri, { file: source, content, version: client.documentVersion(targetUri) }],
  ]);
  function checkSnapshots() {
    signal?.throwIfAborted();
    for (const [uri, before] of snapshots) {
      if (
        client.documentVersion(uri) !== before.version ||
        client.documentContent(uri) !== before.content
      )
        throw sourceChanged(
          "A rename participant changed on the language server. No edits applied.",
        );
    }
  }
  const errorsOf = diagnosticErrors((uri) => {
    const snapshot = snapshots.get(uri);
    return manager.openFile(
      fileOf(uri),
      cwd,
      "symbols",
      signal,
      snapshot === undefined ? undefined : () => Promise.resolve(snapshot.content),
    );
  }, signal);
  await loadQueryProject(client, targetUri, signal);
  // clangd renames unopened files from its index; opened files become participants with edits
  // from a fresh parse.
  const reach = await createClangReach({
    manager,
    cwd,
    errorsOf,
    ...(signal && { signal: signal }),
  })(
    client,
    manager.languageId(path.extname(source)),
    // A selector can end with an overload signature; the name at the declaration has none.
    oldNames[1] || oldNames[0] || "",
  );
  // The server answers for these snapshots, not for whatever is on disk when it finishes.
  // If an indexed file also needs edits, synchronize it before asking for its final ranges.
  async function renameOnSnapshots() {
    checkSnapshots();
    const edit = await requestRename(client, targetUri, position, newName, signal);
    checkSnapshots();
    return renameEntries(edit, client);
  }
  const preview = await renameOnSnapshots();
  for (const uri of preview.keys()) {
    if (uri === targetUri) continue;
    signal?.throwIfAborted();
    const canonical = documentUri(uri, client.rootUri);
    if (canonical !== uri)
      throw new Error("Rename returned a non-canonical participant. No edits applied.");
    const file = fileOf(uri);
    const { content } = await manager.readSourceSnapshot(file, signal);
    const opened = await manager.openFile(file, cwd, "symbols", signal, () =>
      Promise.resolve(content),
    );
    if (opened?.client !== client || opened.uri !== uri)
      throw new Error(
        "A rename participant has a different language server owner. No edits applied.",
      );
    if (client.documentContent(uri) !== content)
      throw sourceChanged("A rename participant changed during synchronization. No edits applied.");
    snapshots.set(uri, { file, content, version: client.documentVersion(uri) });
  }
  const entries = snapshots.size === 1 ? preview : await renameOnSnapshots();
  if (reach !== undefined) {
    const refusal = renameRefusal(
      await clangCoverage(reach, [targetUri, ...entries.keys()], errorsOf, fileOf),
      (file) => (file.startsWith("ssh://") ? file : path.relative(cwd, file)),
    );
    if (refusal !== undefined) throw new Error(refusal);
  }
  // Clang renames names it corrected from a misspelling; those places keep their own text.
  const files: RenamedFile[] = [];
  for (const [uri, serverEdits] of entries) {
    const before = snapshots.get(uri);
    if (!before)
      throw new Error("Rename discovered a new participant after preflight. No edits applied.");
    const edits = await withoutCorrectedNames(
      serverEdits,
      (edit) => ({
        uri,
        start: edit.range.start,
        text: textInRange(before.content, edit.range),
      }),
      oldNames,
      errorsOf,
    );
    if (edits.length === 0) continue;
    assertLspLines(before.content);
    files.push({ source: before.file, uri, content: before.content, edits });
  }
  checkSnapshots();
  return files;
}
