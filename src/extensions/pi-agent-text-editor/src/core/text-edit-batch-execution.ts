import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

export type BatchCallEffect = "not-applied" | "applied" | "unknown";

export type BatchCallExecutionState =
  | "pending"
  | "running"
  | "completed"
  | "failed-not-applied"
  | "failed-applied"
  | "failed-unknown";

export interface BatchCallFailure {
  readonly error: unknown;
  readonly effect: BatchCallEffect;
  readonly result?: AgentToolResult<unknown>;
}

export interface BatchCallExecutionEntry {
  readonly callId: string;
  readonly state: BatchCallExecutionState;
  readonly result?: AgentToolResult<unknown>;
  readonly failure?: BatchCallFailure;
}

export interface BatchExecutionReporter<TDetails = unknown> {
  start(callId: string): void;
  complete(callId: string, result: AgentToolResult<TDetails>): void;
  fail(callId: string, failure: BatchCallFailure): void;
}

export class BatchExecutionJournal {
  private readonly entries: Map<string, BatchCallExecutionEntry>;

  constructor(callIds: readonly string[]) {
    this.entries = new Map(callIds.map((callId) => [callId, { callId, state: "pending" }]));
  }

  reporter(): BatchExecutionReporter {
    return {
      start: (callId) => {
        this.transition(callId, { state: "running" });
      },
      complete: (callId, result) => {
        this.transition(callId, { state: "completed", result });
      },
      fail: (callId, failure) => {
        this.transition(callId, {
          state: `failed-${failure.effect}`,
          failure,
          ...(failure.result !== undefined && { result: failure.result }),
        });
      },
    };
  }

  markRunningUnknown(error: unknown): void {
    for (const entry of this.entries.values()) {
      if (entry.state === "running") {
        this.transition(entry.callId, {
          state: "failed-unknown",
          failure: { error, effect: "unknown" },
        });
      }
    }
  }

  get(callId: string): BatchCallExecutionEntry {
    const entry = this.entries.get(callId);

    if (!entry) {
      throw new Error(`Unknown batch call ${callId}.`);
    }

    return entry;
  }

  snapshot(): readonly BatchCallExecutionEntry[] {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }

  private transition(callId: string, update: Omit<BatchCallExecutionEntry, "callId">): void {
    if (!this.entries.has(callId)) {
      throw new Error(`Unknown batch call ${callId}.`);
    }

    this.entries.set(callId, { callId, ...update });
  }
}
