import { expect, test } from "vitest";

import { characterBoundary } from "#src/index.ts";

test.each([
  { offset: 0, boundary: 0 },
  { offset: 1, boundary: 1 },
  { offset: 2, boundary: 1 },
  { offset: 3, boundary: 3 },
  { offset: 4, boundary: 4 },
])("a cut of a😀b at $offset moves to $boundary", ({ offset, boundary }) => {
  expect(characterBoundary("a😀b", offset)).toBe(boundary);
});
