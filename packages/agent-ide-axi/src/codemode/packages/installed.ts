import { readFile } from "node:fs/promises";
import path from "node:path";

import { Type } from "typebox";
import { Value } from "typebox/value";

/** A package that gives addresses to scripts. */
export interface ScriptPackage {
  readonly name: string;
  readonly folder: string;
  /** What the key `codemode` of its `package.json` holds: the path of its file. */
  readonly entry: unknown;
}

const settingsSchema = Type.Object({
  packages: Type.Array(Type.Union([Type.String(), Type.Object({ source: Type.String() })])),
});
const manifestSchema = Type.Object({
  name: Type.Optional(Type.String()),
  codemode: Type.Unknown(),
});

/** The packages in the settings of Pi that have the key `codemode`, in the order of the settings. */
export async function installedPackages(
  agentDirectory: string,
  home: string,
): Promise<readonly ScriptPackage[]> {
  const settings = await readJson(path.join(agentDirectory, "settings.json"));
  const packages = Value.Check(settingsSchema, settings) ? settings.packages : [];
  const found = await Promise.all(
    packages.map(async (entry): Promise<ScriptPackage | undefined> => {
      const source = typeof entry === "string" ? entry : entry.source;
      const folder = folderOf(source, agentDirectory, home);
      const manifest = await readJson(path.join(folder, "package.json"));
      if (!Value.Check(manifestSchema, manifest)) return undefined;
      return { name: manifest.name ?? path.basename(folder), folder, entry: manifest.codemode };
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

/** Undefined for a file that is missing or broken: Pi itself tells the user about it. */
async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}
