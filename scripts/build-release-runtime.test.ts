import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test } from "vitest";

import { buildReleaseRuntime } from "#scripts/build-release-runtime.ts";

/** The compiled target of every public subpath of a package that exports these source files. */
async function compiledTargets(names: readonly string[]): Promise<Record<string, string>> {
  const directory = await mkdtemp(path.join(tmpdir(), "ide-release-names-"));
  try {
    for (const name of names)
      await writeFile(path.join(directory, `${name}.ts`), `export const value = "${name}";\n`);
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({
        name: "fixture",
        files: [],
        exports: Object.fromEntries(names.map((name) => [`./${name}`, `./${name}.ts`])),
      }),
    );
    await buildReleaseRuntime(directory, directory, []);
    const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8")) as {
      exports: Record<string, { default: string }>;
    };
    return Object.fromEntries(
      Object.entries(manifest.exports).map(([name, value]) => [name, value.default]),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("adding a public subpath keeps the compiled targets of the others", async () => {
  const before = await compiledTargets(["read", "search"]);
  const after = await compiledTargets(["added", "read", "search"]);
  expect(after).toMatchObject(before);
  expect(new Set(Object.values(after)).size).toBe(3);
});
