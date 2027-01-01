import { expect, test } from "vitest";

import { firstLines } from "#src/core/first-lines.ts";

test("a short text stays as it is", () => {
  expect(firstLines("a\nb\n")).toEqual({ content: "a\nb\n", shown: 2, total: 2 });
});

test("a text with many lines keeps the first ones", () => {
  const { content, shown, total } = firstLines("x\n".repeat(3000));
  expect({ lines: content.split("\n").length, shown, total }).toEqual({
    lines: 2000,
    shown: 2000,
    total: 3000,
  });
});

test("long lines count by their bytes, and no line is cut", () => {
  const line = "é".repeat(10_000);
  expect(firstLines([line, line, line].join("\n"))).toEqual({
    content: `${line}\n${line}`,
    shown: 2,
    total: 3,
  });
  expect(firstLines("x".repeat(60_000))).toEqual({ content: "", shown: 0, total: 1 });
});
