import type {
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { redactSearchError } from "./search.ts";
import type { SearchDetails } from "./types.ts";

export const BACKGROUND_SEARCH_MESSAGE = "web-search:result";
export const BACKGROUND_SEARCH_CARD = "web-search:card";

/** Full agent-facing completion, independent of the card's collapsed view. */
export interface BackgroundSearchResult {
  requestId: string;
  /** Real visible outer execution, captured from tool events before the launch returns. */
  parentToolCallId?: string;
  query: string;
  status: "completed" | "failed";
  durationMs: number;
  search?: SearchDetails;
  error?: string;
}

/** Serializes all result data once, including answer text and redacted diagnostics. */
export function formatBackgroundSearchResult(result: BackgroundSearchResult): string {
  return `Background web search result:\n${JSON.stringify(result, null, 2)}`;
}

type SearchContext = {
  signal?: AbortSignal;
  isIdle: ExtensionContext["isIdle"];
  ui: Pick<ExtensionContext["ui"], "setStatus">;
};

interface SearchJob {
  requestId: string;
  parentToolCallId?: string;
  controller: AbortController;
  query: string;
  startedAt: number;
  done: Promise<void>;
  finish: () => void;
  finished?: boolean;
}
interface ReadyResult {
  job: SearchJob;
  result: BackgroundSearchResult;
}
interface DeliveryBoundary {
  entries: SessionBoundaryDraft[];
  outcome: "completed" | "aborted" | "error";
  context: { canContinue: boolean };
}

/** Owns detached searches for one session branch and routes each completion exactly once. */
export class BackgroundSearchRuntime {
  private readonly jobs = new Map<string, SearchJob>();
  private ready: ReadyResult[] = [];
  private cards: BackgroundSearchResult[] = [];
  private readonly owners = new Map<string, string | undefined>();
  private waiting = new Set<string>();
  private notifyWait?: () => void;
  private context?: SearchContext;
  private removeAbortListener?: () => void;
  private turnSignal?: AbortSignal;
  private idleDeliveryPending = false;

  constructor(private readonly pi: Pick<ExtensionAPI, "sendMessage" | "appendEntry">) {}

  pendingWork() {
    return [...this.jobs.values()].map((job) => ({
      kind: "web search",
      summary: job.query,
      state: job.finished ? "delivering" : "running",
      wakes: true,
      wakeOn: "results",
      startedAt: job.startedAt,
    }));
  }

  /** Resolves only observed execution ancestry; an unknown parent remains ownerless. */
  executionStarted(toolCallId: string, parentToolCallId?: string): void {
    this.owners.set(
      toolCallId,
      parentToolCallId === undefined ? toolCallId : this.owners.get(parentToolCallId),
    );
  }

  /** Releases active ancestry after launches have copied their visible owner. */
  executionEnded(toolCallId: string): void {
    this.owners.delete(toolCallId);
  }

  /** Refreshes the context and observes explicit cancellation without owning the tool-call lifetime. */
  setContext(ctx: SearchContext): void {
    this.context = ctx;
    if (this.turnSignal !== ctx.signal) {
      this.removeAbortListener?.();
      this.turnSignal = ctx.signal;
      const signal = ctx.signal;
      const abort = () => this.cancelAll(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      this.removeAbortListener = () => signal?.removeEventListener("abort", abort);
    }
  }

  /** Starts a search with its own controller and returns a receipt before it completes. */
  start(
    requestId: string,
    query: string,
    search: (signal: AbortSignal) => Promise<SearchDetails>,
    ctx: SearchContext,
  ) {
    ctx.signal?.throwIfAborted();
    this.setContext(ctx);
    if (this.jobs.has(requestId)) throw new Error(`Background search already exists: ${requestId}`);
    let finish!: () => void;
    const job: SearchJob = {
      requestId,
      query,
      startedAt: Date.now(),
      parentToolCallId: this.owners.get(requestId),
      controller: new AbortController(),
      done: new Promise((resolve) => {
        finish = resolve;
      }),
      finish: () => finish(),
    };
    this.jobs.set(requestId, job);
    this.updateStatus();
    const started = Date.now();
    void Promise.resolve()
      .then(() => {
        job.controller.signal.throwIfAborted();
        return search(job.controller.signal);
      })
      .then(
        (details) =>
          this.complete(job, {
            requestId,
            query,
            status: details.error ? "failed" : "completed",
            durationMs: details.durationMs,
            search: {
              ...details,
              ...(details.error && { error: redactSearchError(details.error) }),
              ...(details.attempts && {
                attempts: details.attempts.map((attempt) => ({
                  ...attempt,
                  ...(attempt.error && { error: redactSearchError(attempt.error) }),
                })),
              }),
              ...(details.native && {
                native: {
                  ...details.native,
                  ...(details.native.error && { error: redactSearchError(details.native.error) }),
                },
              }),
            },
          }),
        (error: unknown) =>
          this.complete(job, {
            requestId,
            query,
            status: "failed",
            durationMs: Date.now() - started,
            error: redactSearchError(error instanceof Error ? error.message : "Web search failed"),
          }),
      );
    return { requestId, query, status: "running" as const };
  }

  /** Returns the first usable foreground source while retaining the other sources for delivery. */
  startProgressive(
    requestId: string,
    query: string,
    search: (
      signal: AbortSignal,
      onSource: (details: SearchDetails) => void,
    ) => Promise<SearchDetails>,
    ctx: SearchContext,
    background: boolean,
    signal?: AbortSignal,
  ): Promise<SearchDetails> {
    ctx.signal?.throwIfAborted();
    signal?.throwIfAborted();
    this.setContext(ctx);
    if (this.jobs.has(requestId)) throw new Error(`Background search already exists: ${requestId}`);
    let finish!: () => void;
    const job: SearchJob = {
      requestId,
      query,
      startedAt: Date.now(),
      parentToolCallId: this.owners.get(requestId),
      controller: new AbortController(),
      done: new Promise((resolve) => {
        finish = resolve;
      }),
      finish: () => finish(),
    };
    this.jobs.set(requestId, job);
    this.updateStatus();
    const started = Date.now();
    let firstReturned = false;
    let emitted = 0;
    const buffered: SearchDetails[] = [];
    let resolveFirst!: (details: SearchDetails) => void;
    let rejectFirst!: (error: unknown) => void;
    const first = new Promise<SearchDetails>((resolve, reject) => {
      resolveFirst = resolve;
      rejectFirst = reject;
    });
    const cancelled = () => rejectFirst(job.controller.signal.reason);
    job.controller.signal.addEventListener("abort", cancelled, { once: true });
    const callerAbort = () => this.cancelAll(signal?.reason);
    signal?.addEventListener("abort", callerAbort, { once: true });
    const queue = (details: SearchDetails) =>
      this.enqueue(job, {
        requestId,
        query,
        status: details.error ? "failed" : "completed",
        durationMs: details.durationMs,
        search: details,
      });
    const onSource = (details: SearchDetails) => {
      if (this.jobs.get(requestId) !== job || job.controller.signal.aborted) return;
      emitted++;
      if (background) {
        queue(details);
        return;
      }
      if (!firstReturned) {
        if (!details.error && (details.results.length > 0 || details.answer?.trim())) {
          firstReturned = true;
          signal?.removeEventListener("abort", callerAbort);
          resolveFirst(details);
          for (const item of buffered) queue(item);
          buffered.length = 0;
        } else buffered.push(details);
      } else queue(details);
    };
    void Promise.resolve()
      .then(() => {
        job.controller.signal.throwIfAborted();
        return search(job.controller.signal, onSource);
      })
      .then(
        (details) => {
          if (this.jobs.get(requestId) !== job || job.controller.signal.aborted) return;
          if (background) {
            if (!emitted) queue(details);
            resolveFirst(details);
          } else if (!firstReturned) resolveFirst(details);
          this.finishJob(job);
        },
        (error) => {
          if (this.jobs.get(requestId) !== job || job.controller.signal.aborted) return;
          if (firstReturned || background)
            this.enqueue(job, {
              requestId,
              query,
              status: "failed",
              durationMs: Date.now() - started,
              error: redactSearchError(
                error instanceof Error ? error.message : "Web search failed",
              ),
            });
          if (!firstReturned) rejectFirst(error);
          this.finishJob(job);
        },
      )
      .finally(() => {
        signal?.removeEventListener("abort", callerAbort);
        job.controller.signal.removeEventListener("abort", cancelled);
      });
    return first;
  }

  /** Waits for the current outstanding set; reserves those results against automatic delivery. */
  async wait(signal?: AbortSignal): Promise<BackgroundSearchResult[]> {
    signal?.throwIfAborted();
    if (this.waiting.size) throw new Error("Another web search wait is already active");
    const snapshot = [...this.jobs.values()];
    if (!snapshot.length) return [];
    const reserved = new Set(snapshot.map((job) => job.requestId));
    this.waiting = reserved;
    const abort = () => this.cancelAll(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await new Promise<void>((resolve) => {
        const check = () => {
          if (
            this.ready.some((item) => reserved.has(item.job.requestId)) ||
            snapshot.every((job) => job.finished || job.controller.signal.aborted)
          )
            resolve();
        };
        this.notifyWait = check;
        check();
      });
      signal?.throwIfAborted();
      if (snapshot.some((job) => job.controller.signal.aborted))
        throw new DOMException("Background search wait interrupted", "AbortError");
      const results = this.takeReady((job) => reserved.has(job.requestId));
      this.cards.push(...results);
      return results;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (this.waiting === reserved) this.waiting = new Set();
      this.notifyWait = undefined;
      this.deliverIdle();
    }
  }

  /** Adds ready messages only after all tool results are safe to commit to session history. */
  deliverBoundary(event: DeliveryBoundary): BoundaryResult | undefined {
    if (event.outcome !== "completed" || this.context?.signal?.aborted) {
      this.cancelAll();
      return;
    }
    const results = event.context.canContinue
      ? this.takeReady((job) => !this.waiting.has(job.requestId))
      : [];
    const cards = [...this.cards, ...results];
    if (!cards.length) return;
    this.cards = [];
    return {
      entries: [
        ...event.entries,
        ...cards.map((result) => this.card(result)),
        ...results.map((result) => ({ type: "custom_message" as const, ...this.message(result) })),
      ],
      ...(results.length > 0 && { continue: true }),
    };
  }

  /** Wakes a fully idle agent with one result; remaining results use the next atomic boundary. */
  deliverIdle(): void {
    if (this.idleDeliveryPending || !this.context?.isIdle() || this.context.signal) return;
    const item = this.ready.find(({ job }) => !this.waiting.has(job.requestId));
    if (!item) return;
    const [result] = this.takeReady((_job, candidate) => candidate === item);
    if (!result) return;
    this.idleDeliveryPending = true;
    this.pi.appendEntry(BACKGROUND_SEARCH_CARD, result);
    this.pi.sendMessage(this.message(result), { triggerTurn: true });
  }

  /** Clears the idle wake guard when a real new turn or settlement is observed. */
  resume(ctx: SearchContext): void {
    this.idleDeliveryPending = false;
    this.setContext(ctx);
  }

  /** Cancels branch work without waking the agent; ownership receipts survive Stop. */
  cancelAll(reason?: unknown): void {
    this.clearJobs(true, reason);
  }

  private clearJobs(persistCancellation: boolean, reason?: unknown): void {
    const cancelled = [...this.jobs.values()];
    // Detach first: abort listeners can reenter cancellation, and transports may
    // ignore abort or finish after a different branch reuses the same call ID.
    this.jobs.clear();
    this.ready = [];
    this.cards = [];
    this.waiting = new Set();
    this.idleDeliveryPending = false;
    for (const job of cancelled) {
      job.controller.abort(
        reason === undefined
          ? new DOMException("Background web search cancelled", "AbortError")
          : reason,
      );
      job.finish();
    }
    this.updateStatus();
    this.notifyWait?.();
    if (persistCancellation) {
      for (const job of cancelled)
        this.pi.appendEntry("web-search:cancelled", {
          requestId: job.requestId,
          ...(job.parentToolCallId !== undefined && { parentToolCallId: job.parentToolCallId }),
          status: "cancelled",
        });
    }
  }

  /** Disposes session resources on reload/shutdown, or starts fresh in a different branch. */
  reset(ctx?: SearchContext): void {
    this.clearJobs(false);
    this.owners.clear();
    this.removeAbortListener?.();
    this.removeAbortListener = undefined;
    this.turnSignal = undefined;
    this.context = undefined;
    if (ctx) this.setContext(ctx);
  }

  /** Whether a search still has source work in flight. */
  isPending(requestId: string): boolean {
    const job = this.jobs.get(requestId);
    return Boolean(job && !job.finished);
  }

  /** Number of completed results still awaiting a delivery path. */
  readyCount(): number {
    return this.ready.length;
  }

  private complete(job: SearchJob, result: BackgroundSearchResult): void {
    this.enqueue(job, result);
    this.finishJob(job);
  }

  private enqueue(job: SearchJob, result: BackgroundSearchResult): void {
    if (this.jobs.get(job.requestId) !== job || job.controller.signal.aborted) return;
    this.ready.push({
      job,
      result: {
        ...result,
        ...(job.parentToolCallId !== undefined && { parentToolCallId: job.parentToolCallId }),
      },
    });
    this.notifyWait?.();
    this.updateStatus();
    this.deliverIdle();
  }

  private finishJob(job: SearchJob): void {
    if (this.jobs.get(job.requestId) !== job) return;
    job.finished = true;
    job.finish();
    this.notifyWait?.();
    if (!this.ready.some((item) => item.job === job)) this.jobs.delete(job.requestId);
    this.updateStatus();
  }

  private takeReady(
    matches: (job: SearchJob, item: ReadyResult) => boolean,
  ): BackgroundSearchResult[] {
    const selected = this.ready.filter((item) => matches(item.job, item));
    this.ready = this.ready.filter((item) => !selected.includes(item));
    for (const { job } of selected)
      if (job.finished && !this.ready.some((item) => item.job === job))
        this.jobs.delete(job.requestId);
    this.updateStatus();
    return selected.map((item) => item.result);
  }

  private card(result: BackgroundSearchResult): SessionBoundaryDraft {
    return { type: "custom", customType: BACKGROUND_SEARCH_CARD, data: result };
  }

  private message(result: BackgroundSearchResult) {
    return {
      customType: BACKGROUND_SEARCH_MESSAGE,
      content: formatBackgroundSearchResult(result),
      display: false,
      details: result,
    };
  }

  private updateStatus(): void {
    const pending = [...this.jobs.values()].filter((job) => !job.finished).length;
    this.context?.ui.setStatus(
      "web-search:background",
      pending ? `Web search: ${pending} running` : undefined,
    );
  }
}
