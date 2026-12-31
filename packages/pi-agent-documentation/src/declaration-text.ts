import { readFileSync } from "node:fs";

/**
 * The text of a file with the types of script functions, as the model reads it. The code uses the
 * same file for its types, so the text cannot become false.
 */
export function declarationText(file: URL): string {
  return readFileSync(file, "utf8")
    .replaceAll(/^import [^;]*;$/gmu, "")
    .replaceAll(/^export /gmu, "")
    .trim();
}
