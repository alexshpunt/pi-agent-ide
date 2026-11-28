import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AgentDataError } from "#agent-data/errors.ts";

/** Another process that holds the lock this long without finishing is presumed dead. */
const STALE_AFTER_MS = 30_000;
const POLL_MS = 25;
export const DEFAULT_LOCK_TIMEOUT_MS = 15_000;

interface Owner {
  readonly pid: number;
  readonly host: string;
  readonly nonce: string;
}

function code(error: unknown): string | undefined {
  return error && typeof error === "object" ? (error as { code?: string }).code : undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return code(error) === "EPERM";
  }
}

async function readOwner(directory: string): Promise<Owner | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path.join(directory, "owner.json"), "utf8"));
    if (value && typeof value === "object") {
      const { pid, host, nonce } = value as Partial<Owner>;
      if (typeof pid === "number" && typeof host === "string" && typeof nonce === "string") {
        return { pid, host, nonce };
      }
    }
  } catch {
    // A lock whose owner is not written yet is judged by its age.
  }
  return undefined;
}

/**
 * A lock held by a process of this machine is stale exactly when that process is gone, however
 * long it runs. Any other lock, from another machine on a shared folder or with no owner
 * written, is stale after `STALE_AFTER_MS`.
 */
async function isStale(directory: string): Promise<boolean> {
  const owner = await readOwner(directory);
  if (owner?.host === os.hostname()) return !alive(owner.pid);
  try {
    return Date.now() - (await stat(directory)).mtimeMs > STALE_AFTER_MS;
  } catch {
    return false;
  }
}

/** Take over a stale lock; at most one process wins the rename. */
async function breakStale(directory: string, seen: Owner | undefined): Promise<void> {
  // Judge again just before the rename: the lock may have been released and taken since.
  if ((await readOwner(directory))?.nonce !== seen?.nonce || !(await isStale(directory))) return;
  const graveyard = `${directory}.stale.${randomBytes(4).toString("hex")}`;
  try {
    await rename(directory, graveyard);
  } catch {
    return;
  }
  await rm(graveyard, { recursive: true, force: true }).catch(() => {});
}

/**
 * Hold a lock shared by every process that uses `directory`, such as two Pi sessions in one
 * project, while `work` runs. The lock is a folder created atomically; a lock left by a crashed
 * process is detected by its owner and age and taken over.
 */
export async function withFileLock<T>(
  directory: string,
  timeoutMs: number,
  work: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  const nonce = randomBytes(8).toString("hex");
  await mkdir(path.dirname(directory), { recursive: true });
  for (;;) {
    try {
      await mkdir(directory);
      break;
    } catch (error) {
      if (code(error) !== "EEXIST") throw error;
    }
    if (await isStale(directory)) await breakStale(directory, await readOwner(directory));
    if (Date.now() > deadline) {
      throw new AgentDataError(
        "AGENT_DATA_LOCK_TIMEOUT",
        `The store lock ${directory} stayed busy for ${timeoutMs} ms.`,
      );
    }
    await sleep(POLL_MS + Math.floor(Math.random() * POLL_MS));
  }
  try {
    const owner: Owner = { pid: process.pid, host: os.hostname(), nonce };
    await writeFile(path.join(directory, "owner.json"), JSON.stringify(owner));
    return await work();
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
