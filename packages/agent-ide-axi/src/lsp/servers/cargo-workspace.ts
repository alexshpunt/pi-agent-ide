import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * The directory rust-analyzer should be rooted at for a Cargo package: the root of the Cargo
 * workspace that lists the package as a member, or the package's own directory when there is
 * none. rust-analyzer loads the whole workspace whichever member it starts from, so one server
 * per workspace root serves every crate, where one per crate would each load the same workspace.
 */
export async function cargoWorkspaceRoot(directory: string): Promise<string> {
  const start = path.resolve(directory);
  const own = await manifestOf(start);
  if (own === undefined || hasWorkspace(own)) return start;
  for (let parent = path.dirname(start); ; parent = path.dirname(parent)) {
    const manifest = await manifestOf(parent);
    if (manifest !== undefined && hasWorkspace(manifest)) {
      // Cargo takes the nearest workspace root; a package that root does not list is no member.
      return isMember(manifest, toPosix(path.relative(parent, start))) ? parent : start;
    }
    if (path.dirname(parent) === parent) return start;
  }
}

async function manifestOf(directory: string): Promise<string | undefined> {
  try {
    return await readFile(path.join(directory, "Cargo.toml"), "utf8");
  } catch {
    return undefined;
  }
}

function hasWorkspace(manifest: string): boolean {
  return /^\s*\[workspace\]\s*(?:#.*)?$/mu.test(manifest);
}

/** Whether a workspace manifest's `members` list names the package at `relative` and `exclude` does not. */
function isMember(manifest: string, relative: string): boolean {
  const table = /^\s*\[workspace\]\s*(?:#.*)?$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/mu.exec(
    manifest,
  )?.[1];
  if (table === undefined) return false;
  const members = stringArray(table, "members");
  const excluded = stringArray(table, "exclude");
  return (
    members.some((pattern) => globMatches(pattern, relative)) &&
    !excluded.some((pattern) => relative === pattern || relative.startsWith(`${pattern}/`))
  );
}

function stringArray(table: string, key: string): string[] {
  const list = new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "mu").exec(table)?.[1] ?? "";
  return [...list.matchAll(/"([^"]*)"|'([^']*)'/gu)].map(
    ([, double, single]) => double ?? single ?? "",
  );
}

/** A member pattern: `*` matches within one path segment, `**` across segments. */
function globMatches(pattern: string, relative: string): boolean {
  const expression = pattern
    .replace(/^\.\//u, "")
    .replace(/\/+$/u, "")
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((literal) =>
          literal
            .split("?")
            .map((text) => text.replaceAll(/[.+^${}()|[\]\\]/gu, String.raw`\$&`))
            .join("[^/]"),
        )
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${expression}$`, "u").test(relative);
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}
