import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ResultTargetStore } from "pi-agent-resource";
import { expect, onTestFinished, test } from "vitest";

import { createTextResolver } from "#src/resolvers.ts";
import { SearchSessionStore } from "#src/search-session.ts";

const flags = "🇮🇳".repeat(100);

async function searchResult(content: string): Promise<string> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "pi-search-shortened-rows-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, "flags.txt"), content);
  const resolver = createTextResolver(new SearchSessionStore(undefined, new ResultTargetStore()));
  const context = { cwd, signal: new AbortController().signal };
  const resolved = await resolver.tryResolve({ query: "needle", path: "flags.txt" }, context);
  if (resolved.kind !== "resolved") throw new Error(`Expected matches, got ${resolved.kind}`);
  const [block] = (await resolver.format(resolved.payload, context)).content;
  if (block?.type !== "text") throw new Error("Expected text");
  return block.text;
}

test.each(["", "a"])("the row of a match keeps emoji whole (offset %j)", async (offset) => {
  const text = await searchResult(`${flags}${offset}needle${offset}${flags}\n`);
  expect(text).toContain("needle");
  expect(text).not.toMatch(/\p{Surrogate}/u);
});

test("the summary of many equal lines keeps emoji whole", async () => {
  const text = await searchResult(`${flags}needle\n`.repeat(60));
  expect(text).toContain("(compacted)");
  expect(text).not.toMatch(/\p{Surrogate}/u);
});
