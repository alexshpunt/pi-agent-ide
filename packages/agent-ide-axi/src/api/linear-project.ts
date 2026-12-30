import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

/** Resolve existing ancestors even when the final path does not exist yet. */
export async function canonicalProjectPath(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const missing: string[] = [];
  for (let current = resolved; ; current = path.dirname(current)) {
    try {
      return path.join(await realpath(current), ...missing.reverse());
    } catch {
      if (path.dirname(current) === current) return resolved;
      missing.push(path.basename(current));
    }
  }
}

/** An unreadable binding stops the search rather than exposing a more distant one. */
export class LinearProjectReadError extends Error {
  readonly file: string;

  constructor(file: string, cause: unknown) {
    super(`Cannot read ${file}.`, { cause });
    this.file = file;
  }
}

/** Read the closest .linear-project at or above an absolute working directory. */
export async function readNearestLinearProject(
  directory: string,
): Promise<{ file: string; contents: string } | undefined> {
  for (let current = await canonicalProjectPath(directory); ; current = path.dirname(current)) {
    const file = path.join(current, ".linear-project");
    try {
      return { file, contents: await readFile(file, "utf8") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new LinearProjectReadError(file, error);
    }
    if (path.dirname(current) === current) return undefined;
  }
}
