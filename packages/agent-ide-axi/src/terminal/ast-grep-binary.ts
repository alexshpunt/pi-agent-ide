import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

interface AstGrepPackage {
  resolveBinaryPath(): string | null;
}

let bundled: { readonly path: string | undefined } | undefined;

/**
 * The ast-grep executable that ships with this package, or undefined when the platform package
 * is missing (for example musl Linux, or an install without optional dependencies). It resolves
 * the platform binary directly, so it does not depend on the package's postinstall script.
 */
export function bundledAstGrepPath(): string | undefined {
  if (bundled !== undefined) return bundled.path;
  let found: string | undefined;
  try {
    const { resolveBinaryPath } = require("@ast-grep/cli/postinstall.js") as AstGrepPackage;
    found = resolveBinaryPath() ?? undefined;
  } catch {
    // The bundled package could not be loaded; Bash then uses the PATH as it is.
  }
  bundled = { path: found };
  return found;
}
