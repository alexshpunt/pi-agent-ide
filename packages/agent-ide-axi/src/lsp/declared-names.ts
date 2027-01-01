import { execFile } from "node:child_process";
import path from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

import { bundledAstGrepPath } from "#src/terminal/ast-grep-binary.ts";

const itemSchema = Type.Object({
  name: Type.String(),
  symbolType: Type.String(),
  range: Type.Object({
    start: Type.Object({ line: Type.Integer() }),
    end: Type.Object({ line: Type.Integer() }),
  }),
  isImport: Type.Boolean(),
  isExported: Type.Boolean(),
  members: Type.Optional(Type.Array(Type.Object({ name: Type.String() }))),
});
type Item = Static<typeof itemSchema>;
const outlineSchema = Type.Array(Type.Object({ items: Type.Array(itemSchema) }));

/** Extensions that ast-grep does not know as the name of a language. */
const LANGUAGES: Readonly<Record<string, string>> = {
  mts: "ts",
  cts: "ts",
  mjs: "js",
  cjs: "js",
  h: "cpp",
  hh: "cpp",
  hpp: "cpp",
  cxx: "cpp",
};

/**
 * The names that a text declares or exports for other files, with the members of its types. It is
 * empty for a language that ast-grep does not know. Unlike a language server, it can also read a
 * text that is no longer in the file.
 */
export async function declaredNames(
  filePath: string,
  text: string,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const program = bundledAstGrepPath();
  const extension = path.extname(filePath).slice(1).toLowerCase();
  if (program === undefined || extension === "") return new Set();
  const language = LANGUAGES[extension] ?? extension;
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      program,
      ["outline", "--stdin", "--lang", language, "--items", "all", "--json=compact"],
      { maxBuffer: 64 * 1024 * 1024, signal },
      (error, stdout) => {
        if (signal.aborted) reject(signal.reason);
        else resolve(error ? "[]" : stdout);
      },
    );
    // An unknown language ends the program before it reads the text.
    child.stdin?.on("error", () => {});
    child.stdin?.end(text);
  });
  const items = Value.Parse(outlineSchema, JSON.parse(output)).flatMap((file) => file.items);
  return new Set(
    items
      .filter(({ isImport, isExported }) => !isImport || isExported)
      .flatMap((item) =>
        item.isExported && item.symbolType === "module"
          ? exportedNames(item, text)
          : [item.name, ...(item.members ?? []).map(({ name }) => name)],
      ),
  );
}

/** The names of an export list, such as `export { a, b as c } from "./x.ts"`: a and c. */
function exportedNames({ range }: Item, text: string): string[] {
  const statement = text
    .split("\n")
    .slice(range.start.line, range.end.line + 1)
    .join("\n");
  const list = /\{([^}]*)\}/u.exec(statement)?.[1] ?? "";
  return list.split(",").flatMap((entry) => entry.match(/[\p{L}\p{N}_$]+/gu)?.at(-1) ?? []);
}
