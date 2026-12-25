/**
 * Detects a package that changed on disk while this Pi process kept running.
 *
 * Node and Pi's extension loader cache every `package.json` for the life of the process, so after
 * an update and `/reload` an import by package name can still follow the old `exports` map.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { sameFilePath } from "#src/api/path-identity.ts";

import type { ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";

/** Resolves a specifier the way this process resolves it for a module at `parent`. */
export type ResolveSpecifier = (specifier: string, parent: string) => string;

interface Manifest {
  readonly name?: string;
  readonly exports?: Readonly<Record<string, string | { readonly default?: string }>>;
}

interface NotifyContext {
  readonly ui: Pick<ExtensionContext["ui"], "notify">;
}

const PACKAGE_NAME = "pi-agent-ide";

/**
 * Public subpaths that this process resolves differently from the `exports` map now on disk.
 */
export function staleSubpaths(packageRoot: string, resolve: ResolveSpecifier): string[] {
  const manifestPath = path.join(packageRoot, "package.json");
  const manifest = readManifest(manifestPath);
  if (manifest?.exports === undefined) return [];
  const parent = pathToFileURL(manifestPath).href;
  const stale: string[] = [];
  for (const [subpath, value] of Object.entries(manifest.exports)) {
    const target = typeof value === "string" ? value : value.default;
    if (target === undefined || subpath.includes("*")) continue;
    try {
      const resolved = resolve(path.posix.join(manifest.name ?? PACKAGE_NAME, subpath), parent);
      const file = resolved.startsWith("file:") ? fileURLToPath(resolved) : resolved;
      if (!existsSync(file) || !sameFilePath(file, path.resolve(packageRoot, target))) {
        stale.push(subpath);
      }
    } catch {
      stale.push(subpath);
    }
  }
  return stale;
}

/**
 * Whether an import failed although the `package.json` it names now defines the subpath: the
 * package changed after this process read it.
 */
export function failedOnStaleManifest(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code !== "ERR_PACKAGE_PATH_NOT_EXPORTED" || typeof message !== "string") return false;
  const found =
    /^Package subpath '([^']+)' is not defined by "exports" in (.+?package\.json)/u.exec(message);
  if (found === null) return false;
  const [, subpath = "", manifestPath = ""] = found;
  return readManifest(manifestPath)?.exports?.[subpath] !== undefined;
}

/**
 * A `session_start` handler that says once that Pi needs a restart if, after extensions were
 * loaded again in a running process, this package's public imports no longer lead to the installed
 * files. A started process is skipped: it cannot be stale, and resolving here would cache a
 * manifest that nothing else read.
 */
export function staleReloadNotice(
  resolve: ResolveSpecifier | undefined = processResolve(),
  packageRoot: string | undefined = findPackageRoot(fileURLToPath(import.meta.url)),
): (event: Pick<SessionStartEvent, "reason">, context: NotifyContext) => void {
  let checked = false;
  return (event, context) => {
    if (checked || event.reason === "startup") return;
    checked = true;
    if (resolve === undefined || packageRoot === undefined) return;
    if (staleSubpaths(packageRoot, resolve).length === 0) return;
    context.ui.notify(
      "Pi Agent IDE was updated while Pi was running. Restart Pi: until then, extensions that use Pi Agent IDE may be missing.",
      "warning",
    );
  };
}

/** Pi's extension loader supplies `import.meta.resolve` with the same caches as `import`. */
function processResolve(): ResolveSpecifier | undefined {
  if (typeof import.meta.resolve !== "function") return undefined;
  return (specifier, parent) => import.meta.resolve(specifier, parent);
}

function findPackageRoot(from: string): string | undefined {
  for (let directory = path.dirname(from); ; directory = path.dirname(directory)) {
    if (readManifest(path.join(directory, "package.json"))?.name === PACKAGE_NAME) return directory;
    if (directory === path.dirname(directory)) return undefined;
  }
}

function readManifest(manifestPath: string): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  } catch {
    // A missing or half-written manifest says nothing about staleness.
    return undefined;
  }
}
