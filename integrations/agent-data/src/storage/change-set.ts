import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import { AgentDataError } from "#agent-data/errors.ts";
import { detectRepository, git } from "./git.ts";

/** One file of a change. `text: undefined` deletes the file. Paths are absolute. */
export interface FileChange {
  readonly path: string;
  readonly text: string | undefined;
}

export interface ChangeOptions {
  /** The commit subject, and the description of the change in a plain folder. */
  readonly subject: string;
  /** Extra trailers of the commit message, such as `Pi-Session`. */
  readonly trailers?: Readonly<Record<string, string>>;
  /** Empty folders left by deletions are removed up to, but not including, this folder. */
  readonly root: string;
  /** The work tree to commit in, when the caller detected it already; `null` means none. Detected when omitted. */
  readonly repository?: string | null;
}

export interface ChangeResult {
  readonly subject: string;
  /** The short hash of the commit; absent outside Git and when nothing differed from HEAD. */
  readonly commit?: string;
}

// Both constants are undefined on Windows, where the flags do not exist.
const platformFlags: Partial<typeof constants> = constants;
const NO_FOLLOW = platformFlags.O_NOFOLLOW ?? 0;
const NON_BLOCK = platformFlags.O_NONBLOCK ?? 0;

function code(error: unknown): string | undefined {
  return error && typeof error === "object" ? (error as { code?: string }).code : undefined;
}

/**
 * The text of a regular file, or undefined when there is none. A symbolic link in place of the
 * file is refused, so a link inside the store cannot hand the agent a file from elsewhere.
 */
export async function readTextIfExists(file: string): Promise<string | undefined> {
  try {
    const handle = await open(file, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
    try {
      return (await handle.stat()).isFile() ? await handle.readFile("utf8") : undefined;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (code(error) === "ENOENT" || code(error) === "ENOTDIR") return undefined;
    if (code(error) === "ELOOP") {
      throw new AgentDataError("AGENT_DATA_CORRUPT_FILE", `${file} is a symbolic link.`);
    }
    throw error;
  }
}

/** Write through a temporary file in the same folder and rename it, so a reader never sees half a file. */
export async function writeFileAtomic(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const handle = await open(temporary, "w");
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function pruneEmptyFolders(start: string, root: string): Promise<void> {
  for (
    let folder = start;
    folder !== root && folder.startsWith(root + path.sep);
    folder = path.dirname(folder)
  ) {
    try {
      if ((await readdir(folder)).length > 0) return;
      await rmdir(folder);
    } catch {
      return;
    }
  }
}

async function restore(previous: readonly FileChange[], root: string): Promise<void> {
  for (const { path: file, text } of previous) {
    if (text === undefined) await rm(file, { force: true }).catch(() => {});
    else await writeFileAtomic(file, text).catch(() => {});
  }
  for (const { path: file } of previous) await pruneEmptyFolders(path.dirname(file), root);
}

/**
 * Write the files together. In a Git work tree, commit exactly these paths as one commit before
 * returning; files that are untouched by this change stay untouched, staged or not. When Git
 * refuses (a hook, a missing identity, a lock), the previous files are restored and the call
 * fails with AGENT_DATA_COMMIT_FAILED. Outside Git, or when Git is missing, the files are just saved.
 */
export async function applyChanges(
  changes: readonly FileChange[],
  options: ChangeOptions,
): Promise<ChangeResult> {
  const { subject, root } = options;
  if (changes.length === 0) return { subject };
  const previous: FileChange[] = [];
  for (const { path: file } of changes)
    previous.push({ path: file, text: await readTextIfExists(file) });
  await mkdir(root, { recursive: true });
  const repository =
    options.repository === undefined
      ? await detectRepository(root)
      : (options.repository ?? undefined);
  const pathspec = repository
    ? changes.map(({ path: file }) => path.relative(repository, file).split(path.sep).join("/"))
    : [];
  let failure: unknown;
  let commit: string | undefined;
  try {
    for (const { path: file, text } of changes) {
      if (text === undefined) await rm(file, { force: true });
      else await writeFileAtomic(file, text);
    }
    for (const { path: file, text } of changes) {
      if (text === undefined) await pruneEmptyFolders(path.dirname(file), root);
    }
    if (repository) commit = await commitPaths(repository, changes, pathspec, options);
  } catch (error) {
    failure = error;
  }
  if (failure === undefined) return commit === undefined ? { subject } : { subject, commit };
  await restore(previous, root);
  if (repository) await git(repository, ["reset", "--quiet", "--", ...pathspec]).catch(() => {});
  const cause = failure instanceof Error ? failure : new Error("Unknown failure while saving.");
  if (cause instanceof AgentDataError || !repository) throw cause;
  throw new AgentDataError(
    "AGENT_DATA_COMMIT_FAILED",
    `Git could not commit "${subject}": ${cause.message}`,
  );
}

/** Stage `pathspec` and commit the paths that differ from HEAD. Returns the short hash, or undefined when nothing differs. */
async function commitPaths(
  repository: string,
  changes: readonly FileChange[],
  pathspec: readonly string[],
  { subject, trailers }: ChangeOptions,
): Promise<string | undefined> {
  const written = pathspec.filter((_file, index) => changes[index]?.text !== undefined);
  const deleted = pathspec.filter((_file, index) => changes[index]?.text === undefined);
  if (written.length > 0) await git(repository, ["add", "--", ...written]);
  // A file created and never committed has nothing to unstage or commit.
  if (deleted.length > 0) {
    await git(repository, ["rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...deleted]);
  }
  const differing = (
    await git(repository, [
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      "-z",
      "--",
      ...pathspec,
    ])
  )
    .split("\0")
    .filter(Boolean);
  if (differing.length === 0) return undefined;
  const messages = Object.entries(trailers ?? {}).flatMap(([key, value]) => [
    "-m",
    `${key}: ${value}`,
  ]);
  await git(repository, ["commit", "--quiet", "-m", subject, ...messages, "--", ...differing]);
  // The commit exists now: failing to name it must not undo the change.
  const hash = await git(repository, ["rev-parse", "--short", "HEAD"]).catch(() => "");
  return hash.trim() || undefined;
}
