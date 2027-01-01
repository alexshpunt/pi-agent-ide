import { randomUUID } from "node:crypto";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  type McpOAuthServerStore,
  type McpOAuthState,
  McpRefreshLockBusyError,
} from "@earendil-works/pi-mcp/oauth";
import lockfile from "proper-lockfile";

/** A refresh takes up to 15 seconds, so this waits for one of another process. */
const LOCK_RETRIES = { retries: 40, factor: 1, minTimeout: 500, maxTimeout: 500 };

/**
 * The login of one server, in a file that only the user can read. All chats and the settings share
 * it. A server can give a new refresh token each time, so only one process refreshes at a time.
 */
export class LoginStore implements McpOAuthServerStore {
  constructor(private readonly file: string) {}

  async load(): Promise<McpOAuthState | undefined> {
    try {
      return JSON.parse(await readFile(this.file, "utf8")) as McpOAuthState;
    } catch {
      // Without a file that it can read, the user logs in again.
      return undefined;
    }
  }

  /** Saves a refreshed token. A login that the user deleted meanwhile does not come back. */
  async save(state: McpOAuthState): Promise<void> {
    const exists = await access(this.file).then(
      () => true,
      () => false,
    );
    if (exists) await this.create(state);
  }

  async create(state: McpOAuthState): Promise<void> {
    await this.#createFolder();
    const staging = `${this.file}.${randomUUID()}.tmp`;
    await writeFile(staging, JSON.stringify(state), { mode: 0o600 });
    await rename(staging, this.file);
  }

  /** Waits for a refresh that runs, because it would write the file again. */
  async delete(): Promise<void> {
    const remove = () => rm(this.file, { force: true });
    try {
      await this.withRefreshLock(remove);
    } catch (error) {
      if (!(error instanceof McpRefreshLockBusyError)) throw error;
      await remove();
    }
  }

  async withRefreshLock<T>(action: () => Promise<T>): Promise<T> {
    await this.#createFolder();
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(this.file, {
        realpath: false,
        retries: LOCK_RETRIES,
        // After a sleep of the computer the lock can belong to another process. Its token counts then.
        onCompromised: () => {},
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
      throw new McpRefreshLockBusyError();
    }
    try {
      return await action();
    } finally {
      await release().catch(() => {});
    }
  }

  async #createFolder(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
  }
}

/** A login that is on its way. Its file changes only when the user is through, so a cancel leaves nothing. */
export class PendingLogin implements McpOAuthServerStore {
  #state: McpOAuthState | undefined;
  #refresh: Promise<unknown> = Promise.resolve();

  constructor(private readonly login: LoginStore) {}

  async load(): Promise<McpOAuthState | undefined> {
    return this.#state ?? (await this.login.load());
  }

  save(state: McpOAuthState): void {
    this.#state = state;
  }

  /** A refresh of the old login counts at once: the server can refuse the old token from now on. */
  withRefreshLock<T>(action: () => Promise<T>): Promise<T> {
    const refresh = this.login.withRefreshLock(async () => {
      try {
        return await action();
      } finally {
        if (this.#state !== undefined) await this.login.save(this.#state);
      }
    });
    this.#refresh = refresh.catch(() => {});
    return refresh;
  }

  async keep(): Promise<void> {
    if (this.#state !== undefined) await this.login.create(this.#state);
  }

  /** Resolves when no refresh runs. A process that ends earlier loses the new token. */
  async settled(): Promise<void> {
    await this.#refresh;
  }
}
