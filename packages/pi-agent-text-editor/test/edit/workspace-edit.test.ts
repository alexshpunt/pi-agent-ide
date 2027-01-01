import { expect, test } from "vitest";

import { applyDocumentEdits, documentEdits, documentVersion } from "#src/api/workspace-edit.ts";

const at = (line: number, character: number) => ({ line, character });
const edit = (start: ReturnType<typeof at>, end: ReturnType<typeof at>, newText: string) => ({
  range: { start, end },
  newText,
});

test("all positions refer to the text before the edits", () => {
  const edits = [
    edit(at(1, 0), at(1, 3), "2"),
    edit(at(0, 0), at(0, 3), "first"),
    edit(at(0, 3), at(0, 3), "!"),
    edit(at(0, 3), at(0, 3), "?"),
  ];

  expect(applyDocumentEdits("one\ntwo\n", edits)).toBe("first!?\n2\n");
});

test("a character after the end of its line means that end, and one line more means the end of the file", () => {
  expect(applyDocumentEdits("a\r\nb", [edit(at(0, 9), at(0, 9), "!")])).toBe("a!\r\nb");
  expect(applyDocumentEdits("a\nb", [edit(at(0, 0), at(2, 0), "c")])).toBe("c");
});

test("overlapping edits and absent lines are errors", () => {
  expect(() =>
    applyDocumentEdits("abc", [edit(at(0, 0), at(0, 2), "x"), edit(at(0, 1), at(0, 3), "y")]),
  ).toThrow(Error);
  expect(() => applyDocumentEdits("abc", [edit(at(5, 0), at(5, 1), "x")])).toThrow(Error);
});

test("both forms of a workspace edit give one entry for each document", () => {
  const first = edit(at(0, 0), at(0, 1), "x");
  const second = edit(at(1, 0), at(1, 1), "y");

  expect(
    documentEdits({
      changes: { a: [first], b: [first] },
      documentChanges: [{ textDocument: { uri: "a", version: 7 }, edits: [second] }],
    }),
  ).toEqual([
    { textDocument: { uri: "a", version: 7 }, edits: [first, second] },
    { textDocument: { uri: "b" }, edits: [first] },
  ]);
});

test("a version depends on the text and not on how the file stores it", () => {
  expect(documentVersion("\uFEFFone\r\n")).toBe(documentVersion("one\n"));
  expect(documentVersion("one\n")).not.toBe(documentVersion("two\n"));
});
