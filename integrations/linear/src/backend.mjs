// How the extension and the Herdr Account adapter enter the bundled linear-axi backend. Plain
// JavaScript: the adapter runs under bare Node, which strips no types below node_modules.
import { existsSync } from "node:fs";
import path from "node:path";

/** Executables that run with Node; anything else is a command of its own. */
export const NODE_SCRIPT = /\.[cm]?[jt]s$/u;

/**
 * The CLI of the backend package in `directory`: its source in a working copy, so no build can
 * be forgotten, and its built file in an installed package, which ships no source.
 *
 * @param {string} directory
 */
export function backendCli(directory) {
  const source = path.join(directory, "src", "bin.ts");
  return existsSync(source) ? source : path.join(directory, "dist", "bin.js");
}
