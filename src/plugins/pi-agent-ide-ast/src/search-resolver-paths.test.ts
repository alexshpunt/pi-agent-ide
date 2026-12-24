import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { ResultTargetStore } from "pi-agent-resource";
import { searchDataSchema } from "pi-agent-search/api/search";
import { SearchSessionStore } from "pi-agent-search-text/search-session";
import { Value } from "typebox/value";
import { expect, onTestFinished, test } from "vitest";

import { createAstSearchResolver } from "./search-resolver.ts";

async function workspace(): Promise<string> {
  const base = path.resolve(".tmp/ast-path-tests");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(path.join(cwd, "open"));
  await writeFile(path.join(cwd, "open/kept.ts"), "const kept = 1;\n");
  return cwd;
}

async function search(
  cwd: string,
  request: { path?: string; paths?: string[]; include?: string },
  pattern = "const $NAME = $VALUE;",
) {
  const sessions = new SearchSessionStore(undefined, new ResultTargetStore(), (file) =>
    readFile(file, "utf8"),
  );
  const resolver = createAstSearchResolver((selection, context) =>
    sessions.register(
      selection.request.query,
      selection.matches,
      selection.complete,
      context.cwd,
      context.signal,
      selection.request,
      selection.refresh,
      undefined,
      context.environment,
    ),
  );
  const result = await resolver.tryResolve(
    { query: pattern, ...request, options: { ast: { pattern, language: "typescript" } } },
    { cwd },
  );
  if (result.kind !== "resolved") throw new Error("AST search was not resolved");
  const data = resolver.toScriptData?.(result.payload, {}) as {
    complete: boolean;
    matches: { source: string }[];
    notices?: string[];
  };
  const text = (await resolver.format(result.payload, { cwd })).content[0];
  return {
    data,
    text: text?.type === "text" ? text.text : "",
    files: data.matches.map((match) => path.relative(cwd, match.source)),
  };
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

test("an AST search of only missing paths fails and names every one", async () => {
  const cwd = await workspace();
  await symlink("nowhere", path.join(cwd, "broken"));

  await expect(search(cwd, { path: "absent" })).rejects.toThrow("absent");
  await expect(search(cwd, { path: "absent", include: "**/*.ts" })).rejects.toThrow("absent");
  await expect(search(cwd, { paths: ["absent", "broken"] })).rejects.toThrow(/absent.*broken/u);
});

test("an AST search beside missing paths returns the rest and is not complete", async () => {
  const cwd = await workspace();

  for (const include of [undefined, "**/*.ts"]) {
    const { data, files, text } = await search(cwd, {
      paths: ["absent", "open", "gone"],
      ...(include === undefined ? {} : { include }),
    });
    expect(files).toEqual(["open/kept.ts"]);
    expect(data.complete).toBe(false);
    expect(data.notices?.join("\n")).toMatch(/absent.*gone/u);
    expect(text).toMatch(/absent.*gone/u);
    expect(text).not.toContain(":all:match");
    expect(Value.Check(searchDataSchema, data)).toBe(true);
  }
  const empty = await search(cwd, { paths: ["absent", "open"] }, "export default $VALUE");
  expect(empty.data).toMatchObject({ complete: false, matches: [] });
  expect(empty.text).toContain("absent");
});

test("an AST search names the folders and files it cannot read below its path", async (context) => {
  const cwd = await workspace();
  const folder = path.join(cwd, "closed");
  const file = path.join(cwd, "open/locked.ts");
  await mkdir(folder);
  await writeFile(file, "const kept = 1;\n");
  if (!(await close(folder, () => readdir(folder)))) context.skip();
  if (!(await close(file, () => readFile(file)))) context.skip();

  await expect(search(cwd, { path: "open/locked.ts" })).rejects.toThrow("locked.ts");

  // ast-grep skips a file it cannot read without a word, and reports a folder on stderr.
  const skippedFile = await search(cwd, { path: "open" });
  expect(skippedFile.files).toEqual(["open/kept.ts"]);
  // A path met while walking is named, and every requested path was still searched.
  expect(skippedFile.data.complete).toBe(true);
  expect(skippedFile.data.notices?.join("\n")).toContain("locked.ts");
  expect(skippedFile.text).toContain(":all:match");
  expect(Value.Check(searchDataSchema, skippedFile.data)).toBe(true);

  await chmod(file, 0o644);
  const closedFolder = await search(cwd, { path: "." });
  expect(closedFolder.data.complete).toBe(true);
  expect(closedFolder.data.notices?.join("\n")).toContain("closed");
});
