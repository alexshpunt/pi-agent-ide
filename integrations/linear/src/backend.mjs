// How the extension and the Herdr Account adapter enter the linear-axi package. Plain JavaScript:
// the adapter runs under bare Node, which strips no types below node_modules.
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

/** Executables that run with Node; anything else is a command of its own. */
export const NODE_SCRIPT = /\.[cm]?[jt]s$/u;

/** The CLI of the installed linear-axi package. */
export function backendCli() {
  return path.join(
    path.dirname(require.resolve("@alexshpunt/linear-axi/package.json")),
    "dist",
    "bin.js",
  );
}
