import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { format } from "oxfmt";

import { buildHerdrCatalog } from "#src/composite/herdr-settings/catalog.ts";

const file = path.resolve("src", "composite", "herdr-settings", "catalog.json");
const isCheck = process.argv.includes("--check");
const formatted = await format(file, JSON.stringify(buildHerdrCatalog()));
if (formatted.errors.length > 0)
  throw new Error(`Cannot format ${file}: ${formatted.errors[0]?.message ?? "unknown error"}`);

if (isCheck) {
  const current = await readFile(file, "utf8").catch(() => "");
  if (current !== formatted.code) {
    console.error(`Herdr settings catalog is stale: run pnpm docs:herdr-settings (${file})`);
    process.exitCode = 1;
  }
} else {
  await writeFile(file, formatted.code);
}
