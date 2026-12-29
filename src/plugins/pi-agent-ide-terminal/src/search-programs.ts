import { createRequire } from "node:module";
import path from "node:path";

import { bundledAstGrepPath } from "./ast-grep-binary.ts";
import { bundledBrowserPath } from "./browser-binary.ts";
import { desktopProgramFolder } from "./desktop-program.ts";

const require = createRequire(import.meta.url);

let semanticSearchDirectory: string | undefined;

/** The folder of the program that searches the index of this project, if the project has one. */
export function setSemanticSearchDirectory(directory: string | undefined): void {
  semanticSearchDirectory = directory;
}

export interface InstalledProgramFolders {
  /** For programs that the machine only offers to install. */
  readonly first: readonly string[];
  /** For programs that the machine can get later. Its own programs then have priority. */
  readonly last: readonly string[];
}

let installedPrograms: InstalledProgramFolders = { first: [], last: [] };

/** The folders of the programs that the IDE installs. They do not need to exist yet. */
export function setInstalledProgramFolders(folders: InstalledProgramFolders): void {
  installedPrograms = folders;
}

/**
 * `environment` with the `rg` and `ast-grep` of this package in front of all others, and with its
 * commands for a browser and for windows, and the programs that the IDE installed, after them.
 */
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
  const browser = bundledBrowserPath();
  const last = [browser && path.dirname(browser), desktopProgramFolder()];
  return {
    ...environment,
    [name]: [
      ...directories,
      ...installedPrograms.first,
      inherited,
      ...last,
      ...installedPrograms.last,
    ]
      .filter(Boolean)
      .join(path.delimiter),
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
