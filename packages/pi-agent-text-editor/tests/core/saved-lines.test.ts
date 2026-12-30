import { expect, test } from "vitest";

import { savedLines } from "#src/edit/saved-lines.ts";

const lines = (count: number, change: (line: number) => string = String) =>
  Array.from({ length: count }, (_, index) => `${change(index + 1)}\n`).join("");
const line = (before: string | null, after: string) =>
  savedLines({ path: "a.ts", before, after }).summary;
const places = (before: string, after: string) =>
  savedLines({ path: "a.ts", before, after }).places.map((place) => place.join("\n"));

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

const program = `class Shop {
public:
  void open()
  {
    start();
  }

  void close()
  {
    if (busy) {
      wait();
    }
    stop();
  }
};
`;

test("a changed place comes with the class and the function that it is in", () => {
  expect(places(program, program.replace("stop()", "stop(1)"))).toEqual([
    [
      " 1 class Shop {",
      " 8   void close()",
      " 12     }",
      "-       stop();",
      "+13     stop(1);",
      " 14   }",
    ].join("\n"),
  ]);
});

test("a second place in the same function does not repeat its header", () => {
  const after = program.replace("busy", "full").replace("stop()", "stop(1)");
  const [first, ...others] = places(program, after);
  expect(first).toContain("void close()");
  expect(others.join("\n")).not.toContain("void close()");
});

test("an additional empty line is visible", () => {
  expect(
    places("a\n\nb\n", "a\n\n\nb\n")
      .join("\n")
      .match(/^.\d+ $/gmu),
  ).toHaveLength(2);
});

test("a long block shows its two ends and how many lines are between them", () => {
  const [place] = places("a\nb\n", `a\n${lines(60)}b\n`);
  expect(place?.split("\n")).toHaveLength(9);
  expect(place).toMatch(/^\+2 1$[\s\S]*54[\s\S]*^\+61 60$/mu);
});

test("a new file and a complete rewrite show no text", () => {
  expect(savedLines({ path: "a.ts", before: null, after: lines(5) }).places).toEqual([]);
  expect(
    places(
      lines(40_000, (n) => `old ${n}`),
      lines(30_000, (n) => `new ${n}`),
    ),
  ).toEqual([]);
});
