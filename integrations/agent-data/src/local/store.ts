import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Receipt } from "#agent-data/providers.ts";
import { applyChanges, readTextIfExists, type FileChange } from "#agent-data/storage/change-set.ts";
import { detectRepository } from "#agent-data/storage/git.ts";
import { DEFAULT_LOCK_TIMEOUT_MS, withFileLock } from "#agent-data/storage/lock.ts";

export interface LocalStoreOptions {
  /** The folder that holds the data. It is created on the first save. */
  readonly folder: string;
  /** The Pi session ID that is recorded in the commit message. */
  readonly session?: () => string | undefined;
  /** How long a save waits for another process; 15 seconds when omitted. */
  readonly lockTimeoutMs?: number;
  /** The clock of timestamps; tests replace it. */
  readonly now?: () => Date;
}

/** A change to one file; `path` is relative to the store folder and uses `/`. */
export interface StoreChange {
  readonly path: string;
  readonly text: string | undefined;
}

const META_FOLDER = ".agent-data";
const REPOSITORY_TTL_MS = 5000;
const chains = new Map<string, Promise<unknown>>();

/**
 * The storage primitives of the local providers over one folder of Markdown files: reads,
 * serialized read-modify-write transactions that hold across processes, and saves that
 * become one Git commit in a Git work tree and plain atomic writes elsewhere.
 */
export class LocalStore {
  readonly folder: string;
  private readonly sessionId: () => string | undefined;
  private readonly lockTimeoutMs: number;
  private readonly clock: () => Date;
  private resolvedFolder: string | undefined;
  private detected: { readonly repository: string | null; readonly at: number } | undefined;

  constructor(options: LocalStoreOptions) {
    this.folder = path.resolve(options.folder);
    this.sessionId = options.session ?? (() => undefined);
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.clock = options.now ?? (() => new Date());
  }

  /** The current time as an ISO 8601 string. */
  now(): string {
    return this.clock().toISOString();
  }

  private absolute(relativePath: string, base = this.folder): string {
    return path.join(base, ...relativePath.split("/"));
  }

  /** The text of a file, or undefined when it does not exist. */
  read(relativePath: string): Promise<string | undefined> {
    return readTextIfExists(this.absolute(relativePath));
  }

  /** The names in a folder, sorted; empty when the folder does not exist. */
  async names(relativeFolder: string): Promise<string[]> {
    try {
      const entries = await readdir(this.absolute(relativeFolder), { withFileTypes: true });
      return entries.map((entry) => entry.name).sort((a, b) => a.localeCompare(b, "en"));
    } catch (error) {
      const code =
        error && typeof error === "object" ? (error as { code?: string }).code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      throw error;
    }
  }

  /**
   * Run a read-modify-write while no other save, in this process or any other, changes the
   * store. Reads inside see every earlier save. Do not start another transaction inside `work`:
   * it would wait for this one.
   */
  async transaction<T>(work: () => Promise<T>): Promise<T> {
    const folder = await this.prepare();
    const lock = path.join(folder, META_FOLDER, "lock");
    const turn = (chains.get(lock) ?? Promise.resolve()).then(() =>
      withFileLock(lock, this.lockTimeoutMs, work),
    );
    chains.set(
      lock,
      turn.catch(() => {}),
    );
    return turn;
  }

  /**
   * Save the changes as one commit (in Git) or one set of atomic writes. Call it inside a
   * transaction. A failed save changes nothing.
   */
  async save(changes: readonly StoreChange[], subject: string): Promise<Receipt> {
    const folder = await this.prepare();
    const session = this.sessionId();
    const files: FileChange[] = changes.map((change) => ({
      path: this.absolute(change.path, folder),
      text: change.text,
    }));
    const result = await applyChanges(files, {
      subject,
      root: folder,
      repository: await this.repository(folder),
      ...(session ? { trailers: { "Pi-Session": session } } : {}),
    });
    return result.commit === undefined ? {} : { commit: result.commit };
  }

  /** Whether the folder is in a Git work tree, looked up again after a few seconds so a later `git init` applies. */
  private async repository(folder: string): Promise<string | null> {
    if (this.detected && Date.now() - this.detected.at < REPOSITORY_TTL_MS)
      return this.detected.repository;
    const repository = (await detectRepository(folder)) ?? null;
    this.detected = { repository, at: Date.now() };
    return repository;
  }

  /** Create the folder and its private meta folder once, and return the folder's real path. */
  private async prepare(): Promise<string> {
    if (this.resolvedFolder) return this.resolvedFolder;
    await mkdir(this.folder, { recursive: true });
    // Git reports real paths, so changes are expressed against the real folder.
    const real = await realpath(this.folder);
    await mkdir(path.join(real, META_FOLDER), { recursive: true });
    // The lock lives here and never belongs in a commit.
    await writeFile(path.join(real, META_FOLDER, ".gitignore"), "*\n").catch(() => {});
    this.resolvedFolder = real;
    return real;
  }
}
