import { readFile } from "node:fs/promises";
import path from "node:path";

/** A package that gives addresses to scripts. */
export interface ScriptPackage {
  readonly name: string;
  readonly folder: string;
  /** What the key `codemode` of its `package.json` holds: the path of its file. */
  readonly entry: unknown;
}

/** The packages in the settings of Pi that have the key `codemode`, in the order of the settings. */
export async function installedPackages(
  agentDirectory: string,
  home: string,
): Promise<readonly ScriptPackage[]> {
  const settings = await readObject(path.join(agentDirectory, "settings.json"));
  const packages = Array.isArray(settings?.packages) ? settings.packages : [];
  const found = await Promise.all(
    packages.map(async (entry: unknown): Promise<ScriptPackage | undefined> => {
      const source = isObject(entry) ? entry.source : entry;
      if (typeof source !== "string") return undefined;
      const folder = folderOf(source, agentDirectory, home);
      const manifest = await readObject(path.join(folder, "package.json"));
      if (manifest?.codemode === undefined) return undefined;
      const name = typeof manifest.name === "string" ? manifest.name : path.basename(folder);
      return { name, folder, entry: manifest.codemode };
    }),
  );
  return found.filter((entry) => entry !== undefined);
}

/** Where Pi keeps a package that its settings name. */
export function folderOf(source: string, agentDirectory: string, home: string): string {
  if (source.startsWith("npm:"))
    return path.join(
      agentDirectory,
      "npm/node_modules",
      source.slice(4).replace(/(?<=.)@.*$/u, ""),
    );
  const [, host, repository] =
    /^(?:git:|(?=\w+:\/\/))(?:\w+:\/\/)?(?:[^@/]*@)?([^:/]+)(?::\d+)?[:/](.+?)(?:\.git)?(?:@.*)?$/u.exec(
      source,
    ) ?? [];
  if (host !== undefined && repository !== undefined)
    return path.join(agentDirectory, "git", host, repository);
  if (/^~(?:\/|$)/u.test(source)) return path.join(home, source.slice(1));
  return path.resolve(agentDirectory, source);
}

/** Pi itself tells the user about a file that it cannot read. */
async function readObject(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
