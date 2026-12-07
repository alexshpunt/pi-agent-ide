import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rmdir, stat, unlink } from "node:fs/promises";
import path from "node:path";

/**
 * Cross-process write protocol for `extensions.json`. Herdr Settings edits the same files through the Pierdr
 * settings host, which takes `<file>.lock` (a directory) before it replaces the file; /agent-ide-settings takes the
 * same lock, so the two cannot interleave. A lock older than STALE_MS is a crashed writer's and is broken under
 * `<file>.lock.break`, so that only one waiting writer breaks it and nobody removes a lock another writer just took.
 */
const STALE_MS = 10_000;
const WAIT_MS = 3_000;

async function isStale(directory: string): Promise<boolean> {
  return Date.now() - (await stat(directory)).mtimeMs > STALE_MS;
}

async function breakStale(lock: string): Promise<void> {
  const breaker = `${lock}.break`;
  try {
    await mkdir(breaker);
  } catch (error) {
    if (!isCode(error, "EEXIST")) throw error;
    try {
      if (await isStale(breaker)) {
        const grave = `${breaker}.${randomUUID()}.old`;
        await rename(breaker, grave).then(
          () => rmdir(grave),
          () => undefined,
        );
      }
    } catch {
      // The breaker finished meanwhile.
    }
    return;
  }
  try {
    if (await isStale(lock)) await rmdir(lock);
  } catch {
    // Gone, or replaced by a fresh lock: nothing to break.
  } finally {
    await rmdir(breaker).catch(() => undefined);
  }
}

async function acquire(lock: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      await mkdir(lock);
      return;
    } catch (error) {
      if (!isCode(error, "EEXIST")) throw error;
      try {
        if (await isStale(lock)) {
          await breakStale(lock);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline)
        throw new Error(
          `Another writer holds ${path.basename(path.dirname(lock))} settings; try again.`,
          { cause: error },
        );
      await new Promise((resolve) => setTimeout(resolve, 15 + Math.random() * 25));
    }
  }
}

/** Run `action` while holding the file's lock. */
export async function withConfigLock<T>(configPath: string, action: () => Promise<T>): Promise<T> {
  const lock = `${configPath}.lock`;
  await mkdir(path.dirname(configPath), { recursive: true });
  await acquire(lock);
  try {
    return await action();
  } finally {
    await rmdir(lock).catch(() => undefined);
  }
}

/** Replace the file in one step: a reader sees the old text or the new text, never a partial file. */
export async function writeConfigAtomically(configPath: string, text: string): Promise<void> {
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  let mode = 0o600;
  try {
    mode = (await stat(configPath)).mode & 0o777;
  } catch {
    // A new file.
  }
  try {
    const handle = await open(temporary, "wx", mode);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, configPath);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

function isCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
