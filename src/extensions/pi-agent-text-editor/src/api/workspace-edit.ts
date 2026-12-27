import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";

import { textConvention } from "#src/edit/edit-text.ts";

const positionSchema = Type.Object({
  line: Type.Integer({ minimum: 0 }),
  character: Type.Integer({ minimum: 0 }),
});
const textEditSchema = Type.Object({
  range: Type.Object({ start: positionSchema, end: positionSchema }),
  newText: Type.String(),
});
const documentEditSchema = Type.Object({
  textDocument: Type.Object({
    uri: Type.String({ minLength: 1 }),
    version: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  }),
  edits: Type.Array(textEditSchema),
});

/** The `WorkspaceEdit` of the Language Server Protocol, without its file operations. */
export const workspaceEditSchema = Type.Object({
  changes: Type.Optional(Type.Record(Type.String(), Type.Array(textEditSchema))),
  documentChanges: Type.Optional(Type.Array(documentEditSchema)),
});
export type WorkspaceEdit = Static<typeof workspaceEditSchema>;
export type DocumentEdit = Static<typeof documentEditSchema>;
export type WorkspaceTextEdit = Static<typeof textEditSchema>;
type Position = Static<typeof positionSchema>;

/**
 * The `version` of a document in the edits that `lsp` returns: a number made from its text. It
 * needs no memory of what a server said, and `edit` can check it against the file.
 */
export function documentVersion(stored: string): number {
  const text = textConvention(stored).open(stored);
  // An LSP version is a signed 32-bit integer.
  return createHash("sha256").update(text).digest().readUInt32BE(0) >>> 1;
}

/** All edits of a workspace edit, with one entry for each document. */
export function documentEdits({ changes, documentChanges }: WorkspaceEdit): DocumentEdit[] {
  const documents = new Map<string, DocumentEdit>();
  for (const { textDocument, edits } of [
    ...Object.entries(changes ?? {}).map(([uri, edits]) => ({ textDocument: { uri }, edits })),
    ...(documentChanges ?? []),
  ]) {
    const known = documents.get(textDocument.uri);
    documents.set(textDocument.uri, {
      textDocument: { ...known?.textDocument, ...textDocument },
      edits: [...(known?.edits ?? []), ...edits],
    });
  }
  return [...documents.values()];
}

/** Applies the edits of one document. All their positions refer to `text`. */
export function applyDocumentEdits(text: string, edits: readonly WorkspaceTextEdit[]): string {
  const offsetOf = positionReader(text);
  const changes = edits
    .map(({ range, newText }) => ({
      from: offsetOf(range.start),
      to: offsetOf(range.end),
      newText,
    }))
    // The sort is stable: insertions at one position keep their order, as the protocol requires.
    .toSorted((left, right) => left.from - right.from || left.to - right.to);
  let result = "";
  let end = 0;
  for (const { from, to, newText } of changes) {
    if (from < end || to < from) throw new Error("The edits overlap.");
    result += text.slice(end, from) + newText;
    end = to;
  }
  return result + text.slice(end);
}

function positionReader(text: string): (position: Position) => number {
  const starts = [
    0,
    ...[...text.matchAll(/\r\n|\n|\r/gu)].map((match) => match.index + match[0].length),
  ];
  return ({ line, character }) => {
    const start = starts[line];
    // Servers write the end of a document as the start of the line after it.
    if (start === undefined && line === starts.length && character === 0) return text.length;
    if (start === undefined)
      throw new Error(
        `There is no line ${line}. LSP counts from 0, and the file has ${starts.length} lines.`,
      );
    // The protocol moves a character after the end of the line to that end.
    const next = starts[line + 1];
    const end =
      next === undefined
        ? text.length
        : start + text.slice(start, next).replace(/[\r\n]+$/u, "").length;
    return Math.min(start + character, end);
  };
}
