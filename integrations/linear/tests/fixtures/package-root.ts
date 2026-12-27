import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const linearPackageRoot = path.dirname(fileURLToPath(import.meta.resolve("#linear-package")));

const axi = path.dirname(createRequire(import.meta.url).resolve("@alexshpunt/linear-axi/package.json"));
export const axiCli = path.join(axi, "dist/bin.js");
export const axiWorker = path.join(axi, "dist/worker.js");
/** The clients and offline servers that linear-axi ships for the tests of a host. */
export const axiTesting = path.join(axi, "dist/testing.js");
