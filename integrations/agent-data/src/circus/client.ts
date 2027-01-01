import { execFile } from "node:child_process";
import { AgentDataError } from "#agent-data/errors.ts";
import { normalizeTaskId } from "#agent-data/identifiers.ts";

export interface CircusTask {
  readonly number: string;
  readonly title: string;
  readonly status: "backlog" | "next" | "working" | "done" | "canceled";
  readonly labels?: readonly string[];
  readonly changed: string;
}

export const CIRCUS_TEXTS = ["state", "findings", "deviations", "verification"] as const;
export type CircusText = (typeof CIRCUS_TEXTS)[number];

export interface FullCircusTask extends CircusTask, Readonly<Record<CircusText, string>> {
  readonly description: string;
  /** Lists leave it out. */
  readonly created: string;
  /** The version of all its texts together. */
  readonly version: number;
  readonly log: readonly { readonly time: string; readonly by: string; readonly text: string }[];
  readonly linear?: { readonly url?: string | null } | null;
}

/** Runs `circus` with these arguments. `missing`: Circus answered that it has no such task. */
export type RunHc = (args: readonly string[]) => Promise<unknown>;

export class CircusFailure extends Error {
  readonly isMissing: boolean;
  /** Why Circus refused the command, in its words for the agent. It changed nothing then. */
  readonly refusal: string | undefined;
  constructor(message: string, isMissing: boolean, refusal?: string) {
    super(message);
    this.isMissing = isMissing;
    this.refusal = refusal;
  }
}

/** The reason in an answer such as `{"error":{"kind":"invalid_params","message":"..."}}`. */
export function refusalIn(output: string): string | undefined {
  try {
    const { error } = JSON.parse(output) as { error?: { kind?: unknown; message?: unknown } };
    if (error?.kind !== "invalid_params" || typeof error.message !== "string") return undefined;
    return error.message;
  } catch {
    return undefined;
  }
}

const TIMEOUT_MS = 15_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
/** How `circus` ends when an object does not exist. */
const NOT_FOUND = 3;
/** For how long a task that is not in Circus is not looked up again. An import is rare. */
const ABSENT_MS = 30_000;

/** The option comes before a `--`, because all behind it is text. */
export function withJson(args: readonly string[]): string[] {
  return [...args.slice(0, 2), "--json", ...args.slice(2)];
}

export function hcIn(cwd: string): RunHc {
  return (args) =>
    new Promise((resolve, reject) => {
      const options = { cwd, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT };
      execFile("circus", withJson(args), options, (error, stdout, stderr) => {
        if (error) {
          const output = stderr || stdout;
          const isMissing = error.code === NOT_FOUND;
          reject(new CircusFailure(output || error.message, isMissing, refusalIn(output)));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new CircusFailure("circus gave no JSON", false));
        }
      });
    });
}

/**
 * Which tasks are in Circus. Without `circus`, with an old one or without an answer, no task is, so the
 * project works as before. A task that was there once never goes back to the other store: a save
 * would then get lost.
 */
export class CircusTasks {
  /** Names the project in a command. The chat itself can be outside of it. */
  readonly project: readonly string[];
  private readonly run: RunHc;
  private readonly known = new Set<string>();
  private readonly absent = new Map<string, number>();

  /** `linearProject`: the ID in `.linear-project`. Without it, Circus takes the project of the chat. */
  constructor(run: RunHc, linearProject?: string) {
    this.run = run;
    this.project = linearProject ? [`--project=${linearProject}`] : [];
  }

  async has(taskId: string): Promise<boolean> {
    const id = normalizeTaskId(taskId);
    if (this.known.has(id)) return true;
    if (Date.now() < (this.absent.get(id) ?? 0)) return false;
    try {
      await this.show(id);
      return true;
    } catch {
      this.absent.set(id, Date.now() + ABSENT_MS);
      return false;
    }
  }

  /** Whether new tasks of the project belong here. */
  async isHome(): Promise<boolean> {
    try {
      const found = (await this.run(["tasks", "ls", ...this.project, "--limit", "1"])) as {
        kept_here?: boolean;
      };
      return found.kept_here === true;
    } catch {
      return false;
    }
  }

  async show(taskId: string): Promise<FullCircusTask> {
    const id = normalizeTaskId(taskId);
    const task = await this.ask<FullCircusTask>(["tasks", "show", id, "--log"], "not-applied");
    this.known.add(id);
    return task;
  }

  async ask<T>(args: readonly string[], effect: "not-applied" | "unknown" = "unknown"): Promise<T> {
    try {
      return (await this.run(args)) as T;
    } catch (error) {
      const { message, isMissing, refusal } = error as CircusFailure;
      if (isMissing) throw new AgentDataError("AGENT_DATA_TASK_NOT_FOUND", message);
      const done = refusal === undefined ? effect : "not-applied";
      throw new AgentDataError("AGENT_DATA_REQUEST_FAILED", message, done, refusal);
    }
  }
}
