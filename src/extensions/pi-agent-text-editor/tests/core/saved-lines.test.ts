import { expect, test } from "vitest";

import { savedLine } from "#src/core/mutation-result/saved-lines.ts";

const lines = (count: number, change: (line: number) => string = String) =>
  Array.from({ length: count }, (_, index) => `${change(index + 1)}\n`).join("");
const line = (before: string | null, after: string) => savedLine({ path: "a.ts", before, after });

test.each([
  [
    "a changed line",
    lines(20),
    lines(20, (n) => (n === 12 ? "x" : String(n))),
    "a.ts:12 saved, +1 -1",
  ],
  ["a removed line", lines(20), lines(20).replace("5\n6\n", "6\n"), "a.ts:5 saved, +0 -1"],
  ["an added line", lines(3), lines(4), "a.ts:4 saved, +1 -0"],
  ["a removed line break at the end", "a\nb\n", "a\nb", "a.ts:2 saved, +1 -1"],
  ["all text removed", "a\nb\n", "", "a.ts:1 saved, +0 -2"],
  ["a new file", null, lines(40), "a.ts saved, +40"],
  ["a new empty file", null, "", "a.ts saved, +0"],
  ["the same text", "a\n", "a\n", "a.ts: nothing changed"],
])("%s", (_case, before, after, expected) => {
  expect(line(before, after)).toBe(expected);
});

test("shows only the first places of many", () => {
  expect(
    line(
      lines(100),
      lines(100, (n) => (n % 10 === 0 ? "x" : String(n))),
    ),
  ).toBe("a.ts:10,20,30,40,50,… saved, +10 -10");
});

test("a complete rewrite of a large file is counted without a long comparison", () => {
  const before = lines(40_000, (n) => `old ${n}`);
  const start = performance.now();

  expect(
    line(
      before,
      lines(30_000, (n) => `new ${n}`),
    ),
  ).toBe("a.ts:1 saved, +30000 -40000");
  expect(performance.now() - start).toBeLessThan(2_000);
});
