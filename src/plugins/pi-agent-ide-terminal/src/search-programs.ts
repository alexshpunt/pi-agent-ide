import { createRequire } from "node:module";
import path from "node:path";

import { bundledAstGrepPath } from "./ast-grep-binary.ts";

const require = createRequire(import.meta.url);

let semanticSearchDirectory: string | undefined;

/** The folder of the program that searches the index of this project, if the project has one. */
export function setSemanticSearchDirectory(directory: string | undefined): void {
  semanticSearchDirectory = directory;
}

/** `environment` with the `rg` and `ast-grep` of this package in front of all others. */
export function withSearchPrograms(environment: Record<string, string>): Record<string, string> {
  const programs = [bundledRipgrepPath(), bundledAstGrepPath()].filter(
    (program): program is string => program !== undefined,
  );
  // Windows ignores the case of the name and usually writes it as `Path`.
  const name = Object.keys(environment).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const inherited = environment[name];
  const directories = programs.map((program) => path.dirname(program));
  // A program that the user has in `PATH` keeps its place there.
  if (
    semanticSearchDirectory !== undefined &&
    !inherited?.split(path.delimiter).includes(semanticSearchDirectory)
  )
    directories.push(semanticSearchDirectory);
  return {
    ...environment,
    [name]: [...directories, inherited].filter(Boolean).join(path.delimiter),
  };
}

/** Undefined when no binary exists for this platform. */
function bundledRipgrepPath(): string | undefined {
  try {
    return (require("@vscode/ripgrep") as { readonly rgPath: string }).rgPath;
  } catch {
    return undefined;
  }
}
