import { expect, test } from "vitest";

import { lastLines } from "#src/terminal/last-lines.ts";

test("a text within the limits stays as it is", () => {
  expect(lastLines("a\nb\n", 2, 10)).toMatchObject({
    content: "a\nb\n",
    truncated: false,
    shown: 2,
    total: 2,
  });
});

test("a text with many lines keeps the last ones", () => {
  expect(lastLines("a\nb\nc\n", 2, 10)).toMatchObject({
    content: "b\nc",
    limit: "lines",
    shown: 2,
    total: 3,
  });
});

test("long lines count by their bytes", () => {
  expect(lastLines("éé\néé\néé", 9, 9)).toMatchObject({
    content: "éé\néé",
    limit: "bytes",
    shown: 2,
    total: 3,
  });
});

test("a last line above the limit keeps its end, without a broken character", () => {
  expect(lastLines("a\nééé", 9, 5)).toMatchObject({ content: "éé", limit: "bytes", shown: 1 });
});
