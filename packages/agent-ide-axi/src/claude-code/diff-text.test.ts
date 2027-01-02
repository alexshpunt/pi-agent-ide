import { stripVTControlCharacters } from "node:util";
import { describe, expect, test } from "vitest";

import { diffText } from "./diff-text.ts";

const numbers = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`);

describe("diffText", () => {
  test("shows the changed lines with their numbers, signs and colors", () => {
    const before = numbers(20);
    const after = before.with(1, "second").toSpliced(14, 1);
    const text = diffText([
      { path: "a.ts", before: `${before.join("\n")}\n`, after: `${after.join("\n")}\n` },
    ]);
    expect(stripVTControlCharacters(text).split("\n")).toEqual([
      "a.ts  +1 -2",
      " 1   line 1",
      " 2 - line 2",
      " 2 + second",
      " 3   line 3",
      "   ⋮",
      "14   line 14",
      "15 - line 15",
      "15   line 16",
    ]);
    expect(text).toContain("\u001B[31m 2 - line 2\u001B[39m");
    expect(text).toContain("\u001B[32m 2 + second\u001B[39m");
  });

  test("leaves out files without a change and marks new ones", () => {
    const text = diffText([
      { path: "same.ts", before: "a\n", after: "a\n" },
      { path: "new.ts", before: null, after: "a\n" },
    ]);
    expect(stripVTControlCharacters(text)).toBe("new.ts  new, +1\n1 + a");
  });

  test("the text of a file cannot control the terminal", () => {
    const text = diffText([{ path: "a", before: "", after: "\u001B[2J\tred\u0007" }]);
    expect(stripVTControlCharacters(text)).toBe("a  +1 -0\n1 + ·[2J  red·");
  });

  test("stays below the limit of Claude Code", () => {
    const after = Array.from({ length: 500 }, () => "x".repeat(1000)).join("\n");
    const text = diffText([{ path: "a", before: null, after }]);
    expect(text.length).toBeLessThan(10_000);
    expect(text.split("\n").at(-1)).toContain("441");
  });
});
