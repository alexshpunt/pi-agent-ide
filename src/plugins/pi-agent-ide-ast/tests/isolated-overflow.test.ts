import { expect, test } from "vitest";
import { buildOverflowOutline } from "#src/ast/overflow-outline.ts";
import { buildIsolatedOverflowOutline } from "#src/ast/isolated-overflow.ts";

const request = {
  source: "sample.cpp",
  cwd: "/workspace",
  lines: [
    "// unicode 🐾",
    "int sample(int value) {",
    ...Array.from({ length: 2400 }, () => "  value += 1;"),
    "  return value;",
    "}",
  ],
  budget: { maxLines: 100, maxBytes: 10000 },
};

test("isolated overview matches the in-process overview for the same snapshot", async () => {
  const local = await buildOverflowOutline(request);
  expect(local).toBeDefined();
  expect(await buildIsolatedOverflowOutline(request)).toEqual(local);
}, 60_000);

test("isolated overview works with jiti debug logging enabled", async () => {
  const previous = process.env.JITI_DEBUG;
  process.env.JITI_DEBUG = "1";
  try {
    const local = await buildOverflowOutline(request);
    expect(local).toBeDefined();
    expect(await buildIsolatedOverflowOutline(request)).toEqual(local);
  } finally {
    if (previous === undefined) delete process.env.JITI_DEBUG;
    else process.env.JITI_DEBUG = previous;
  }
}, 60_000);

test("an aborted overview rejects without returning a result", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(buildIsolatedOverflowOutline(request, controller.signal)).rejects.toBeDefined();
});

test("aborting a running overview rejects", async () => {
  const controller = new AbortController();
  const pending = buildIsolatedOverflowOutline(request, controller.signal);
  controller.abort();
  await expect(pending).rejects.toBeDefined();
});

test("an invalid source fails rather than yielding an invented overview", async () => {
  const invalid = { ...request, lines: ["int broken( {"] };
  await expect(buildIsolatedOverflowOutline(invalid)).rejects.toBeDefined();
}, 60_000);
