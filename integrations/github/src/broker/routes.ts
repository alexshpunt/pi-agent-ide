import { execFile } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { CiRepository } from "./github.ts";

const exec = promisify(execFile);

export interface RepositoryRoute extends CiRepository {
  project: string;
  directory: string;
}

async function mainCheckout(directory: string): Promise<boolean> {
  try {
    return (await lstat(path.join(directory, ".git"))).isDirectory();
  } catch {
    return false;
  }
}

/** Resolve routes from main checkouts, just as the GitHub intake does. Conflicts fail closed. */
export async function discoverRoutes(
  roots: string[],
  workspace: string,
): Promise<RepositoryRoute[]> {
  const directories = new Set<string>();
  for (const root of roots) {
    if (await mainCheckout(root)) directories.add(root);
    else {
      let children;
      try {
        children = await readdir(root, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for (const child of children) {
        if (!child.isDirectory()) continue;
        const directory = path.join(root, child.name);
        if (await mainCheckout(directory)) directories.add(directory);
      }
    }
  }
  const routes = new Map<string, RepositoryRoute>();
  const conflicts = new Set<string>();
  for (const directory of [...directories].sort()) {
    let value: unknown;
    try {
      value = JSON.parse(
        await readFile(path.join(directory, ".linear-project"), "utf8"),
      ) as unknown;
    } catch {
      continue;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const binding = value as { workspace?: unknown; project?: unknown };
    if (
      binding.workspace !== workspace ||
      typeof binding.project !== "string" ||
      !binding.project.trim()
    )
      continue;
    const { stdout } = await exec("git", ["-C", directory, "remote", "-v"], {
      maxBuffer: 1024 * 1024,
    });
    for (const match of stdout.matchAll(
      /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\s|$)/g,
    )) {
      const [, owner, name] = match;
      if (owner.toLowerCase() !== workspace.toLowerCase()) continue;
      const key = `${owner}/${name}`.toLowerCase();
      const previous = routes.get(key);
      if (previous && previous.project !== binding.project) {
        conflicts.add(key);
        routes.delete(key);
      } else if (!conflicts.has(key)) {
        routes.set(key, { owner, name, project: binding.project, directory });
      }
    }
  }
  return [...routes.values()];
}
