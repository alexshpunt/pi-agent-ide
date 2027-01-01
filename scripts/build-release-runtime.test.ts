import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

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

test("the source text of a function in a build-time module still runs on its own", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ide-release-build-time-"));
  try {
    await writeFile(
      path.join(directory, "source.build-time.ts"),
      `function greet(name: string): string {
  const polite = (text: string): string => "Dear " + text;
  return polite(name);
}
export const greetSource = greet.toString();\n`,
    );
    await writeFile(
      path.join(directory, "main.ts"),
      `import { greetSource } from "./source.build-time.ts";
export const greeting = (0, eval)("(" + greetSource + ")")("reader");\n`,
    );
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ name: "fixture", files: [], exports: { "./main": "./main.ts" } }),
    );
    await buildReleaseRuntime(directory, directory, []);
    const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8")) as {
      exports: Record<string, { default: string }>;
    };
    const compiled = path.join(directory, manifest.exports["./main"]?.default ?? "");
    // The compiled file is an ES module without a module type, as Pi's loader expects.
    await writeFile(path.join(directory, "dist/package.json"), '{"type":"module"}');

    expect(await import(pathToFileURL(compiled).href)).toMatchObject({ greeting: "Dear reader" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
