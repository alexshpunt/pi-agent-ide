import { createRequire } from "node:module";
import path from "node:path";

import { bundledAstGrepPath } from "#src/plugins/pi-agent-ide-ast/src/ast-grep-binary.ts";

const require = createRequire(import.meta.url);

/** `environment` with the `rg` and `ast-grep` of this package in front of all others. */
export function withSearchPrograms(environment: Record<string, string>): Record<string, string> {
  const programs = [bundledRipgrepPath(), bundledAstGrepPath()].filter(
    (program): program is string => program !== undefined,
  );
  // Windows ignores the case of the name and usually writes it as `Path`.
  const name = Object.keys(environment).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const directories = [...programs.map((program) => path.dirname(program)), environment[name]];
  return { ...environment, [name]: directories.filter(Boolean).join(path.delimiter) };
}

/** Undefined when no binary exists for this platform. */
function bundledRipgrepPath(): string | undefined {
  try {
    return (require("@vscode/ripgrep") as { readonly rgPath: string }).rgPath;
  } catch {
    return undefined;
  }
}
