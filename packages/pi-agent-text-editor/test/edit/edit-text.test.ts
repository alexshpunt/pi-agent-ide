import { describe, expect, test } from "vitest";

import { textConvention } from "pi-agent-text";

import { changesBetween } from "#src/core/changes-between.ts";

/** Every text of up to three lines from a small alphabet, with and without a last line break. */
const texts = (() => {
  const lines = ["a", "b", ""];
  let grown: string[][] = [[]];
  const all: string[][] = [];
  for (let length = 0; length < 3; length += 1) {
    grown = grown.flatMap((start) => lines.map((line) => [...start, line]));
    all.push(...grown);
  }
  return all.map((parts) => parts.join("\n"));
})();

function apply(text: string, changes: ReturnType<typeof changesBetween>): string {
  let result = text;
  for (const { fromA, toA, insertedText } of changes.toReversed())
    result = result.slice(0, fromA) + insertedText + result.slice(toA);
  return result;
}

describe("textConvention", () => {
  test.each([
    ["LF", "", "\n"],
    ["CRLF", "", "\r\n"],
    ["BOM and LF", "\uFEFF", "\n"],
    ["BOM and CRLF", "\uFEFF", "\r\n"],
  ])("hides and restores %s", (_case, bom, ending) => {
    for (const text of texts) {
      const stored = bom + text.replaceAll("\n", ending);
      const convention = textConvention(stored);

      expect(convention.open(stored)).toBe(text);
      expect(convention.save(text)).toBe(stored);
    }
  });

  test("keeps mixed line endings visible", () => {
    const stored = "a\r\nb\nc\r\n";
    const convention = textConvention(stored);

    expect(convention.open(stored)).toBe(stored);
    expect(convention.save(stored)).toBe(stored);
  });
});

test("changesBetween leads from any text to any other", () => {
  for (const before of texts)
    for (const after of texts) expect(apply(before, changesBetween(before, after))).toBe(after);
});
