import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Task } from "#agent-data/providers.ts";

/** One item of the `agent:pending-work` event, as the consumers read it. */
export interface PendingTask {
  readonly kind: "task";
  readonly summary: string;
  readonly state: string;
  readonly wakes: false;
  readonly startedAt: number;
}

/** How long a read status is trusted before a snapshot starts a new read in the background. */
export const STATUS_TTL_MS = 60_000;

/** The statuses that end a task; every other status, known or not, is open work. */
const FINAL_STATUSES = new Set(["done", "canceled", "cancelled"]);

export function isFinalStatus(status: string): boolean {
  return FINAL_STATUSES.has(status.trim().toLowerCase());
}

/** What the tracker knows about the bound task's status. */
export type Known =
  /** Not read yet, or the read failed: an unreadable status is not evidence of closure. */
  | { readonly kind: "unknown" }
  /** The project's tasks domain serves no card, so the task cannot be judged. */
  | { readonly kind: "no-provider" }
  | { readonly kind: "status"; readonly status: string };

/** Reads the bound task's card; resolves undefined when the project serves no task provider. */
export type ReadCard = (identifier: string, cwd: string) => Promise<Task | undefined>;

/**
 * Tracks whether the session's bound task is still open and reports it as pending work. The
 * snapshot is synchronous, so it answers from the last read status and refreshes it in the
 * background once it is older than `STATUS_TTL_MS`; a caller that needs a fresh answer awaits
 * `refresh()` first.
 */
export class BoundTaskPending {
  private binding: { identifier: string; startedAt: number; cwd: string } | undefined;
  private known: Known = { kind: "unknown" };
  private readAt = 0;
  private inflight: Promise<void> | undefined;
  /** Grows with every change of the binding, so a read of a former binding is discarded. */
  private generation = 0;

  constructor(
    private readonly readCard: ReadCard,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Bind to a task, or to nothing. Binding the same task again keeps its start time and what is
   * known about it. `observed` is the card status the caller has just read, when it has one.
   */
  bind(
    identifier: string | undefined,
    cwd: string,
    options: { startedAt?: number; observed?: Known } = {},
  ): void {
    if (identifier === undefined) {
      this.binding = undefined;
      this.generation++;
      return;
    }
    if (this.binding?.identifier === identifier) {
      this.binding.cwd = cwd;
    } else {
      this.binding = { identifier, startedAt: options.startedAt ?? this.now(), cwd };
      this.known = { kind: "unknown" };
      this.readAt = 0;
      this.generation++;
    }
    if (options.observed) this.record(options.observed);
  }

  private record(known: Known): void {
    this.known = known;
    this.readAt = this.now();
  }

  /** Read the status now. Never rejects; a failed read leaves the task pending. */
  refresh(): Promise<void> {
    const binding = this.binding;
    if (!binding) return Promise.resolve();
    if (this.inflight) return this.inflight;
    const generation = this.generation;
    const run = (async () => {
      let known: Known;
      try {
        const card = await this.readCard(binding.identifier, binding.cwd);
        known = card ? { kind: "status", status: card.status } : { kind: "no-provider" };
      } catch {
        known = { kind: "unknown" };
      }
      if (generation === this.generation) this.record(known);
    })().finally(() => {
      if (this.inflight === run) this.inflight = undefined;
    });
    this.inflight = run;
    return run;
  }

  /** The pending items right now: one while the bound task is open or unreadable, else none. */
  snapshot(): PendingTask[] {
    const binding = this.binding;
    if (!binding) return [];
    if (this.now() - this.readAt >= STATUS_TTL_MS) void this.refresh();
    const { known } = this;
    if (known.kind === "no-provider") return [];
    if (known.kind === "status" && isFinalStatus(known.status)) return [];
    const state = known.kind === "status" ? known.status : "unknown";
    return [
      {
        kind: "task",
        summary:
          known.kind === "status"
            ? `Bound task ${binding.identifier} [${known.status}]`
            : `Bound task ${binding.identifier} (status unreadable)`,
        state,
        wakes: false,
        startedAt: binding.startedAt,
      },
    ];
  }
}

/** Answer `agent:pending-work` requests with the tracker's current snapshot. */
export function publishBoundTask(pi: ExtensionAPI, tracker: BoundTaskPending): () => void {
  return pi.events.on("agent:pending-work", (value: unknown) => {
    if (!value || typeof value !== "object") return;
    const request = value as { version?: unknown; add?: unknown };
    if (request.version !== 1 || typeof request.add !== "function") return;
    const add = request.add as (item: PendingTask) => void;
    for (const item of tracker.snapshot()) add(item);
  });
}
