import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { CiState } from "./ci-state.ts";
import type { NoticeRequest } from "./notices.ts";
import type { GithubEvent } from "./transport.ts";

export interface PendingCi {
  type: "ci";
  id: string;
  project: string;
  message: string;
  createdAt?: number;
  kind?: "red" | "green" | "skipped";
  /** "local" is a notice of a local service: its text is free and it never raises an alarm. */
  source?: "deploy" | "local";
  repository?: string;
  unheardSince?: number;
  unheardNotified?: boolean;
  unheardCancelled?: boolean;
  alarmSource?: "receiver";
  /** A "CI finished" message: only this session gets it, and `address` names its request. */
  session?: string;
  address?: string;
}

export interface BranchRecord {
  branch: string;
  head: string;
  /** The newest commit whose own runs proved it green. */
  lastGreen?: string;
  /** When the workflows of `lastGreen` started; absent for a commit without runs. */
  lastGreenAt?: string;
  state: CiState;
  complete: boolean;
}

export interface BrokerState {
  version: 1;
  seq?: number;
  branches: Partial<Record<string, BranchRecord>>;
  pending: PendingCi[];
  deploys?: GithubEvent[];
  requests?: NoticeRequest[];
  /** The commit of the last red notice by repository and project. */
  redNotices?: Partial<Record<string, string>>;
  /** When each local notice was acknowledged, by its id, to answer a repeat without a delivery. */
  localAcks?: Partial<Record<string, number>>;
}

/** An atomic state file commits the stream cursor together with derived state and pending messages. */
export class BrokerStore {
  readonly #file: string;
  state: BrokerState = { version: 1, branches: {}, pending: [] };

  constructor(file: string) {
    this.#file = file;
  }

  async load(): Promise<void> {
    let file;
    try {
      file = await open(this.#file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > 32 * 1024 * 1024
      )
        throw new Error("Unsafe broker state file");
      const data: unknown = JSON.parse(await file.readFile("utf8"));
      if (!data || typeof data !== "object" || Array.isArray(data))
        throw new Error("Invalid broker state");
      const state = data as Partial<BrokerState>;
      if (
        state.version !== 1 ||
        !state.branches ||
        typeof state.branches !== "object" ||
        !Array.isArray(state.pending) ||
        (state.seq !== undefined && (!Number.isSafeInteger(state.seq) || state.seq < 0))
      )
        throw new Error("Invalid broker state");
      this.state = state as BrokerState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      await file?.close();
    }
  }

  async save(next: BrokerState): Promise<void> {
    const directory = path.dirname(this.#file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = path.join(directory, `.broker-${randomUUID()}.tmp`);
    try {
      const file = await open(temp, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(next));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, this.#file);
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
      this.state = next;
    } finally {
      await unlink(temp).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
}
