import { describe, expect, test } from "vitest";

import { textConvention } from "pi-agent-text";

import { textChangesBetween } from "#src/edit/edit-text.ts";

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

function apply(text: string, changes: ReturnType<typeof textChangesBetween>): string {
  let result = text;
  for (const { from, to, insert } of changes.toReversed())
    result = result.slice(0, from) + insert + result.slice(to);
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

test("textChangesBetween leads from any text to any other", () => {
  for (const before of texts)
    for (const after of texts) expect(apply(before, textChangesBetween(before, after))).toBe(after);
});
