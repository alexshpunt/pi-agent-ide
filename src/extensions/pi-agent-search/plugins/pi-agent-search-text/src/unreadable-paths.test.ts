import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { searchDataSchema } from "pi-agent-search/api/search";
import { Value } from "typebox/value";
import { expect, onTestFinished, test } from "vitest";

import { searchFuzzy, searchFuzzyAlternative } from "#src/fuzzy-search.ts";
import { createFileResolver } from "#src/resolvers.ts";
import { searchText } from "#src/search-backend.ts";
import { createSearchRecipe, runSearchRecipe } from "#src/search-recipe.ts";

interface FilesData {
  readonly files: string[];
  readonly complete: boolean;
  readonly notices?: string[];
}

async function workspace(): Promise<string> {
  const base = path.resolve(".tmp/unreadable-path-tests");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(path.join(cwd, "open"));
  await writeFile(path.join(cwd, "open/kept.ts"), "const kept = 1;\n");
  return cwd;
}

/** Close a path to this user; false when the user reads it anyway, as root does. */
async function close(target: string, read: () => Promise<unknown>): Promise<boolean> {
  await chmod(target, 0o000);
  onTestFinished(() => chmod(target, 0o755));
  return read().then(
    () => false,
    () => true,
  );
}

async function searchNames(cwd: string, request: { path?: string; paths?: string[] }) {
  const resolver = createFileResolver();
  const result = await resolver.tryResolve(
    { query: "*.ts", ...request, options: { files: { pattern: "*.ts" } } },
    { cwd },
  );
  if (result.kind !== "resolved") throw new Error("file search was not resolved");
  return resolver.toScriptData?.(result.payload, {}) as FilesData;
}

test("a search of only missing paths fails and names every one", async () => {
  const cwd = await workspace();
  await symlink("nowhere", path.join(cwd, "broken"));

  for (const search of [
    () => searchNames(cwd, { path: "absent" }),
    () => searchText({ query: "kept", path: "absent" }, cwd),
  ])
    await expect(search()).rejects.toThrow("absent");
  for (const search of [
    () => searchNames(cwd, { paths: ["absent", "broken"] }),
    () => searchText({ query: "kept", paths: ["absent", "broken"] }, cwd),
  ])
    await expect(search()).rejects.toThrow(/absent.*broken/u);
});

test("a file search beside missing paths returns the rest and reports data of the public shape", async () => {
  const cwd = await workspace();

  const data = await searchNames(cwd, { paths: ["absent", "open", "gone"] });

  expect(data.files).toEqual(["open/kept.ts"]);
  expect(data.complete).toBe(false);
  expect(data.notices?.join("\n")).toMatch(/absent.*gone/u);
  expect(Value.Check(searchDataSchema, data)).toBe(true);
});

test("a text search beside missing paths returns the rest and is not complete", async () => {
  const cwd = await workspace();

  const result = await runSearchRecipe(
    createSearchRecipe({ query: "kept", paths: ["absent", "open", "gone"] }),
    cwd,
  );

  expect(result.matches.map((match) => path.relative(cwd, match.source))).toEqual(["open/kept.ts"]);
  expect(result.complete).toBe(false);
  expect(result.notices.join("\n")).toMatch(/absent.*gone/u);
});

test("possible names are found in listed paths written with a leading @", async () => {
  const cwd = await workspace();

  const result = await searchFuzzy({ query: "cosnt", paths: ["@open", "@absent"] }, cwd);
  const replayed = await searchFuzzyAlternative({ query: "const", paths: ["open", "absent"] }, cwd);

  expect(result?.candidates.map((candidate) => candidate.identifier)).toContain("const");
  // A possible name of a list with a missing path does not hold every match.
  expect(result?.candidates.every((candidate) => !candidate.complete)).toBe(true);
  expect(replayed.complete).toBe(false);
});

test("a closed folder and a file without read permission are named", async (context) => {
  const cwd = await workspace();
  const folder = path.join(cwd, "closed");
  const file = path.join(cwd, "locked.ts");
  await mkdir(folder);
  await writeFile(file, "const kept = 1;\n");
  if (!(await close(folder, () => readdir(folder)))) context.skip();
  if (!(await close(file, () => readFile(file)))) context.skip();

  await expect(searchNames(cwd, { path: "closed" })).rejects.toThrow("closed");
  await expect(searchText({ query: "kept", path: "locked.ts" }, cwd)).rejects.toThrow("locked.ts");
  const result = await searchText({ query: "kept", paths: ["closed", "locked.ts", "open"] }, cwd);
  expect(result.matches).toHaveLength(1);
  expect(result.unreadable?.count).toBe(2);
  // Listing a file's name needs no permission to read it.
  expect((await searchNames(cwd, { path: "locked.ts" })).files).toEqual(["locked.ts"]);
});

test("a folder closed below a searched path is named and leaves the result complete", async (context) => {
  const cwd = await workspace();
  const folder = path.join(cwd, "closed");
  await mkdir(folder);
  if (!(await close(folder, () => readdir(folder)))) context.skip();

  const found = await runSearchRecipe(createSearchRecipe({ query: "kept", path: "." }), cwd);
  const names = await searchNames(cwd, { path: "." });

  expect(found.complete).toBe(true);
  expect(found.notices.join("\n")).toContain("closed");
  expect(names.complete).toBe(true);
  expect(names.notices?.join("\n")).toContain("closed");
});
