import path from "node:path";
import { fileURLToPath } from "node:url";
import { changesBetween } from "pi-agent-text-editor/api/mutation-guard";

import type { IdeAffectedFile, IdeEditedText } from "#src/api/plugin-protocol.ts";
import { withLspDocuments } from "#src/lsp/servers/document-leases.ts";
import type { LspPosition, LspRange } from "#src/lsp/servers/types.ts";
import { declaredNames } from "./declared-names.ts";
import { LspRequests } from "./lsp-request.ts";
import type { LspManagerProvider } from "./manager-provider.ts";

/** Most files that one edit makes the server check. */
const MAX_FILES = 16;
/** Most declarations whose uses are asked for after one edit. */
const MAX_SYMBOLS = 12;
/** Most removed names that are searched for in the text of the project. */
const MAX_REMOVED_NAMES = 8;

/** LSP SymbolKind values. */
const FILE_KINDS: ReadonlySet<number> = new Set([1, 2, 3, 4]);
/**
 * Method, constructor, function, variable, constant. The names inside them are local, or a use of
 * them is also a use of the outer name.
 */
const OPAQUE_KINDS: ReadonlySet<number> = new Set([6, 9, 12, 13, 14]);

const CLANG: ReadonlySet<string> = new Set(["c", "cpp", "objective-c", "objective-cpp"]);
/** Languages whose files can use each other. */
const FAMILIES: readonly ReadonlySet<string>[] = [
  new Set(["typescript", "typescriptreact", "javascript", "javascriptreact", "vue", "svelte"]),
  CLANG,
];

/** A DocumentSymbol, or the older SymbolInformation, which has a location. */
interface ServerSymbol {
  readonly name: string;
  readonly kind: number;
  readonly range?: LspRange;
  readonly selectionRange?: LspRange;
  readonly location?: { readonly range: LspRange };
  readonly children?: readonly ServerSymbol[];
}

/**
 * Finds the files that an edit can break: those that use a changed declaration, as the language
 * server knows them, and those whose text still has a name that the edit removed. The server
 * cannot find the uses of a removed name, because it no longer knows the declaration.
 */
export function findAffectedFiles(
  managerFor: LspManagerProvider,
  filePath: string,
  edit: IdeEditedText,
): Promise<IdeAffectedFile[]> {
  return withLspDocuments(() => affectedFiles(managerFor, filePath, edit));
}

async function affectedFiles(
  managerFor: LspManagerProvider,
  filePath: string,
  { cwd, before, after, signal }: IdeEditedText,
): Promise<IdeAffectedFile[]> {
  const changes = changesBetween(before, after);
  if (changes.length === 0) return [];
  const requests = new LspRequests(managerFor);
  const textDocument = { uri: filePath };
  const ask = <Answer>(method: string, position?: LspPosition) =>
    requests.send(
      { method, params: { textDocument, ...(position && { position }) } },
      cwd,
      signal,
    ) as Promise<Answer | null>;

  const symbols = (await ask<ServerSymbol[]>("textDocument/documentSymbol")) ?? [];
  const lineOf = lineCounter(after);
  const changed = changedSymbols(
    symbols,
    changes.map(({ fromB, toB }) => ({
      first: lineOf(fromB),
      last: lineOf(Math.max(fromB, toB - 1)),
    })),
  );
  const { manager, client, languageId } = await openEdited(managerFor, filePath, cwd, signal);
  const languages = FAMILIES.find((family) => family.has(languageId)) ?? new Set([languageId]);
  const filesNaming = async (name: string): Promise<readonly string[]> => {
    const search = (word: string) => manager.filesContaining(client, word, languages, signal);
    const files = (await search(name)) ?? [];
    if (files.length <= MAX_FILES) return files;
    const naming = new Set(await search(path.parse(filePath).name));
    return [...files].sort((left, right) => Number(naming.has(right)) - Number(naming.has(left)));
  };
  const usesOf = async (symbol: ServerSymbol): Promise<readonly string[]> => {
    // clangd knows the uses in closed files only from an index that it builds later.
    if (languages === CLANG)
      return filesNaming(symbol.name.match(/[\p{L}\p{N}_]+/gu)?.at(-1) ?? "");
    const uses = await ask<{ uri: string }[]>("textDocument/references", nameStart(symbol, after));
    return (uses ?? []).map(({ uri }) => (uri.startsWith("file://") ? fileURLToPath(uri) : uri));
  };

  const found = new Map<string, IdeAffectedFile>();
  const isFull = () => found.size >= MAX_FILES;
  for (const symbol of changed.slice(0, MAX_SYMBOLS)) {
    if (isFull()) break;
    for (const file of await usesOf(symbol))
      if (file !== filePath && !isFull()) found.set(file, { filePath: file });
  }

  const declared = await declaredNames(filePath, after, signal);
  const removed = [...(await declaredNames(filePath, before, signal))].filter(
    (name) => !declared.has(name),
  );
  for (const name of removed.slice(0, MAX_REMOVED_NAMES)) {
    if (isFull()) break;
    for (const file of await filesNaming(name)) {
      if (file === filePath) continue;
      const known = found.get(file);
      if (known === undefined ? isFull() : known.removedNames === undefined) continue;
      found.set(file, { filePath: file, removedNames: [...(known?.removedNames ?? []), name] });
    }
  }
  return [...found.values()];
}

/** The declarations that contain a changed line, the inner ones first. */
function changedSymbols(
  symbols: readonly ServerSymbol[],
  lines: readonly { readonly first: number; readonly last: number }[],
): ServerSymbol[] {
  const isChanged = ({ start, end }: LspRange) =>
    lines.some(({ first, last }) => first <= end.line && last >= start.line);
  const inner: ServerSymbol[][] = [];
  const visit = (level: readonly ServerSymbol[], depth: number) => {
    for (const symbol of level) {
      if (!isChanged(rangeOf(symbol))) continue;
      if (!FILE_KINDS.has(symbol.kind)) (inner[depth] ??= []).push(symbol);
      if (!OPAQUE_KINDS.has(symbol.kind)) visit(symbol.children ?? [], depth + 1);
    }
  };
  visit(symbols, 0);
  return inner.reverse().flat();
}

function rangeOf(symbol: ServerSymbol): LspRange {
  const range = symbol.range ?? symbol.location?.range;
  if (range === undefined) throw new Error("The language server gave a symbol without a range.");
  return range;
}

/** Where the name is. A SymbolInformation gives only the start of the whole declaration. */
function nameStart(symbol: ServerSymbol, text: string): LspPosition {
  if (symbol.selectionRange !== undefined) return symbol.selectionRange.start;
  const { line, character } = rangeOf(symbol).start;
  const at = (text.split("\n")[line] ?? "").indexOf(symbol.name, character);
  return { line, character: at < 0 ? character : at };
}

async function openEdited(
  managerFor: LspManagerProvider,
  filePath: string,
  cwd: string,
  signal: AbortSignal,
) {
  const manager = await managerFor(cwd, filePath, signal);
  const opened = await manager.openFile(filePath, cwd, "symbols", signal);
  if (opened === null) throw new Error(`No language server for ${filePath}`);
  return { manager, ...opened };
}

/** Gives the line of an offset, counted from 0. */
function lineCounter(text: string): (offset: number) => number {
  return (offset) => text.slice(0, offset).split("\n").length - 1;
}
