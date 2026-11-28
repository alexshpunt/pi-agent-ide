import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { addressOf } from "./address.ts";

/** Resolve a path whose tail may not exist yet through its nearest existing ancestor. */
function canonical(target: string): string {
  const rest: string[] = [];
  let current = target;
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return target;
    rest.unshift(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync(current), ...rest);
}

/** The absolute local path of a file-tool source, resolving a relative path against `cwd`. */
function localPath(source: unknown, cwd: string | undefined): string | undefined {
  if (typeof source !== "string" || source === "") return undefined;
  if (source.startsWith("file://")) return fileURLToPath(source);
  if (path.isAbsolute(source)) return source;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(source) || !cwd) return undefined;
  return path.resolve(cwd, source);
}

/** The store-relative path of a file-tool source inside `root`, or undefined outside it. */
function storePath(root: string, source: unknown, cwd: string | undefined): string | undefined {
  const target = localPath(source, cwd);
  if (!target) return undefined;
  const relative = path.relative(root, canonical(target));
  if (relative === "") return "";
  // oxlint-disable-next-line repo/no-parent-paths -- the check that a path stays below its root
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return undefined;
  }
  return relative.split(path.sep).join("/");
}

/** Why a file tool may not touch this source, or undefined when it lies outside the store. */
export function fileAccessDenial(root: string, source: unknown, cwd?: string): string | undefined {
  const relative = storePath(root, source, cwd);
  if (relative === undefined) return undefined;
  // Records and catalog directories have addresses; other files point to the store index.
  const address =
    relative.endsWith(".md") || !relative.includes(".") ? addressOf(relative) : "memory://";
  return `Memory records are memory:// resources, not files: use ${address} with the same tool. Read docs:memory.`;
}
