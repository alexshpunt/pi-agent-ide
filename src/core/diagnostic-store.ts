import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveCodeViewPath } from "#src/code-view/reference.ts";

import type {
  IdeDiagnosticReport,
  IdeDiagnosticReadContext,
  IdeDiagnosticResult,
  IdeDiagnosticSnapshot,
  IdeDiagnosticSource,
  IdeDiagnosticFileReader,
} from "#src/api/plugin-protocol.ts";
import type { Diagnostic, ToolContext } from "#src/toolchain/types.ts";

/** Findings of one file: all of them for the user, and only the new errors for the agent. */
export interface DiagnosticNotification {
  readonly filePath: string;
  readonly results: readonly IdeDiagnosticResult[];
  /** Errors that the agent has not heard of yet, one on each line. Empty when there are none. */
  readonly text: string;
  /** Visible execution that produced this exact checked snapshot, when known. */
  readonly parentToolCallId?: string;
}

interface FileState {
  readonly cwd: string;
  readonly filePath: string;
  readonly content: string;
  readonly parentToolCallId?: string;
  readonly controller: AbortController;
  readonly results: Map<string, IdeDiagnosticResult>;
  readonly jobs: Promise<void>[];
  readonly publications: Map<string, number>;
}

/** Session-owned background checks shared by reads and compact agent notifications. */
export class DiagnosticStore {
  private readonly files = new Map<string, FileState>();
  private readonly dirty = new Set<FileState>();
  private readonly sent = new Map<string, string>();
  /** Errors of each source that the agent knows, for each file. */
  private readonly known = new Map<string, Map<string, readonly string[]>>();
  private readonly queue: (() => Promise<void>)[] = [];
  private running = 0;
  private disposed = false;
  private readonly changeListeners = new Set<(cwd: string, findings: boolean) => void>();

  /** Observe published reports immediately, independently of agent turns. */
  onDidChange(listener: (cwd: string, findings: boolean) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  constructor(
    private readonly sources: readonly IdeDiagnosticSource[],
    private readonly options: {
      readWaitMs?: number;
      checkTimeoutMs?: number;
      concurrency?: number;
      readers?: readonly IdeDiagnosticFileReader[];
    } = {},
  ) {}

  /** Schedule final edit text without waiting for a diagnostic provider. */
  schedule(
    filePath: string,
    content: string,
    { cwd, parentToolCallId }: ToolContext & { readonly parentToolCallId?: string },
  ): void {
    if (!this.disposed) this.ensure(filePath, content, cwd, parentToolCallId);
  }

  /** Read one current text snapshot; never label unfinished checks as clean. */
  async read(
    filePath: string,
    { cwd, mode, signal }: IdeDiagnosticReadContext,
  ): Promise<IdeDiagnosticSnapshot> {
    signal?.throwIfAborted();
    this.assertActive();
    const absolute = resolveCodeViewPath(filePath, cwd);
    const content = await this.readText(absolute, cwd, signal);
    this.assertActive();
    const state = this.ensure(absolute, content, cwd);
    this.retryPassingFailures(state);
    if (mode === "complete") await this.waitComplete(state, signal);
    else if (mode !== "snapshot")
      await waitAtMost(Promise.all(state.jobs), this.options.readWaitMs ?? 5000);
    signal?.throwIfAborted();
    this.assertActive();
    const currentText = await this.readText(absolute, cwd, signal);
    this.assertActive();
    const current = this.ensure(absolute, currentText, cwd);
    if (mode === "complete" && current !== state)
      throw Object.assign(new Error("File changed during diagnostics"), {
        code: "DIAGNOSTICS_STALE",
      });
    return { filePath: absolute, content: current.content, results: [...current.results.values()] };
  }

  private async waitComplete(state: FileState, signal?: AbortSignal): Promise<void> {
    const combined = signal
      ? AbortSignal.any([signal, state.controller.signal])
      : state.controller.signal;
    combined.throwIfAborted();
    const cleanupWaiters: (() => void)[] = [];
    await new Promise<void>((resolve, reject) => {
      const fail = (code: string) =>
        reject(Object.assign(new Error(code), { code, details: [...state.results.values()] }));
      const check = () => {
        const results = [...state.results.values()];
        if (results.some((result) => result.status === "unavailable"))
          fail("DIAGNOSTICS_UNAVAILABLE");
        else if (results.every((result) => result.status === "ready")) resolve();
      };
      const abort = () => reject(combined.reason);
      const detach = this.onDidChange(check);
      const timer = setTimeout(
        () => fail("DIAGNOSTICS_TIMEOUT"),
        this.options.checkTimeoutMs ?? 30_000,
      );
      combined.addEventListener("abort", abort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        detach();
        combined.removeEventListener("abort", abort);
      };
      // Cleanup follows either outcome without changing the original rejection.
      void Promise.resolve().then(check);
      cleanupWaiters.push(cleanup);
    }).finally(() => {
      for (const cleanup of cleanupWaiters) cleanup();
    });
  }
  /** Drain current findings for delivery. Pending, unavailable and empty reports stay silent. */
  async takeNotifications(cwd: string): Promise<DiagnosticNotification[]> {
    const notifications: DiagnosticNotification[] = [];
    for (const state of [...this.dirty]) {
      if (state.cwd !== (cwd.includes("://") ? cwd : path.resolve(cwd))) continue;
      this.dirty.delete(state);
      if (!(await this.isCurrent(state))) continue;
      const results = [...state.results.values()].filter(hasFindings);
      const key = this.key(state.filePath, state.cwd);
      // Fingerprint only what is delivered: empty provider updates must not resend the same report.
      const fingerprint = JSON.stringify(results);
      if (this.sent.get(key) === fingerprint) continue;
      this.sent.set(key, fingerprint);
      // Remember the empty state so a later recurrence can notify again.
      if (results.length === 0) continue;
      const source = state.filePath.includes("://")
        ? state.filePath
        : path.relative(cwd, state.filePath);
      notifications.push({
        filePath: source,
        ...(state.parentToolCallId === undefined
          ? {}
          : { parentToolCallId: state.parentToolCallId }),
        results,
        text: this.newErrors(key, source, results),
      });
    }
    return notifications;
  }

  /** The errors that no earlier delivery named. An edit moves lines, so the line does not count. */
  private newErrors(key: string, file: string, results: readonly IdeDiagnosticResult[]): string {
    const known = this.known.get(key) ?? new Map<string, readonly string[]>();
    this.known.set(key, known);
    const lines = results.flatMap(({ source, diagnostics }) => {
      const errors = diagnostics.filter((item) => item.severity === "error");
      const before = [...(known.get(source) ?? [])];
      known.set(source, errors.map(identity));
      return errors
        .filter((error) => {
          const index = before.indexOf(identity(error));
          if (index >= 0) before.splice(index, 1);
          return index < 0;
        })
        .map((error) => errorLine(file, source, error));
    });
    const hidden = lines.length - MAX_ERRORS;
    return [
      ...lines.slice(0, MAX_ERRORS),
      ...(hidden > 0 ? [`${file}: ${hidden} more ${hidden === 1 ? "error" : "errors"}`] : []),
    ].join("\n");
  }

  /** Invalidate all revision-bound callbacks and cancel session-owned work. */
  dispose(): void {
    this.disposed = true;
    this.changeListeners.clear();
    for (const state of this.files.values()) state.controller.abort();
    this.files.clear();
    this.dirty.clear();
    this.sent.clear();
    this.known.clear();
    // Queued jobs drain as cancelled jobs so their waiters can finish.
    this.pump();
  }

  /** Ask again the sources whose check failed for a passing reason; other results stay. */
  private retryPassingFailures(state: FileState): void {
    for (const source of this.sources)
      if (state.results.get(source.id)?.transient) this.enqueue(state, source);
  }

  /** Mark the source pending and queue its check of this snapshot. */
  private enqueue(state: FileState, source: IdeDiagnosticSource): void {
    state.results.set(source.id, { source: source.id, status: "pending", diagnostics: [] });
    const job = new Promise<void>((resolve) => {
      this.queue.push(async () => {
        try {
          await this.check(state, source);
        } finally {
          resolve();
        }
      });
    });
    state.jobs.push(job);
    // Start providers after the edit completion observer has returned.
    queueMicrotask(() => this.pump());
  }

  private async readText(source: string, cwd: string, signal?: AbortSignal): Promise<string> {
    for (const reader of this.options.readers ?? []) {
      const content = await reader.readText(source, { cwd, signal });
      if (content !== undefined) return content;
    }
    if (source.includes("://"))
      throw Object.assign(new Error("No diagnostic reader for resource owner"), {
        code: "UNSUPPORTED_SOURCE",
      });
    return readFile(source, { encoding: "utf8", signal });
  }
  private key(filePath: string, cwd: string): string {
    return JSON.stringify([
      cwd.includes("://") ? cwd : path.resolve(cwd),
      resolveCodeViewPath(filePath, cwd),
    ]);
  }

  private ensure(
    filePath: string,
    content: string,
    cwd: string,
    parentToolCallId?: string,
  ): FileState {
    const key = this.key(filePath, cwd);
    const previous = this.files.get(key);
    if (previous?.content === content) return previous;
    previous?.controller.abort();
    if (previous) this.dirty.delete(previous);
    const state: FileState = {
      cwd: cwd.includes("://") ? cwd : path.resolve(cwd),
      filePath: resolveCodeViewPath(filePath, cwd),
      content,
      ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
      controller: new AbortController(),
      results: new Map(),
      jobs: [],
      publications: new Map(),
    };
    this.files.set(key, state);

    if (this.sources.length === 0)
      state.results.set("diagnostics", {
        source: "diagnostics",
        status: "unavailable",
        diagnostics: [],
        reason: "No diagnostic sources registered",
      });
    this.dirty.add(state);
    for (const source of this.sources) this.enqueue(state, source);
    return state;
  }

  private pump(): void {
    while (this.running < (this.options.concurrency ?? 4) && this.queue.length > 0) {
      const job = this.queue.shift();
      if (!job) break;
      this.running++;
      void job().finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private active(state: FileState): boolean {
    return !this.disposed && !state.controller.signal.aborted;
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("Diagnostics session has ended");
  }

  private async isCurrent(state: FileState): Promise<boolean> {
    if (!this.active(state)) return false;
    const content = await this.readText(state.filePath, state.cwd, state.controller.signal).catch(
      () => undefined,
    );
    return this.active(state) && content === state.content;
  }

  private async publish(
    state: FileState,
    source: string,
    report: IdeDiagnosticReport,
  ): Promise<void> {
    const publication = (state.publications.get(source) ?? 0) + 1;
    state.publications.set(source, publication);
    if (!(await this.isCurrent(state)) || state.publications.get(source) !== publication) return;
    const result: IdeDiagnosticResult = { ...report, source: report.source ?? source };
    if (JSON.stringify(state.results.get(source)) === JSON.stringify(result)) return;
    state.results.set(source, result);
    this.dirty.add(state);
    // The agent repaired these errors, so it hears of them when they come back.
    if (result.status === "ready" && result.diagnostics.length === 0)
      this.known.get(this.key(state.filePath, state.cwd))?.delete(result.source);
    const findings = [...state.results.values()].some(hasFindings);
    if (!findings) this.sent.delete(this.key(state.filePath, state.cwd));
    for (const listener of this.changeListeners) listener(state.cwd, findings);
  }

  private async check(state: FileState, source: IdeDiagnosticSource): Promise<void> {
    if (!(await this.isCurrent(state))) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, state.controller.signal]);

    if (signal.aborted) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        timeout = setTimeout(
          () => controller.abort(new Error("Diagnostic check timed out")),
          this.options.checkTimeoutMs ?? 30_000,
        );
      });
      const result = await Promise.race([
        source.diagnose(state.filePath, {
          cwd: state.cwd,
          content: state.content,
          signal,
          publish: (report) => {
            if (!signal.aborted) void this.publish(state, source.id, report);
          },
        }),
        aborted,
      ]);
      await this.publish(state, source.id, result);
    } catch (error) {
      await this.publish(state, source.id, {
        status: "unavailable",
        diagnostics: [],
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearTimeout(timeout);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }
}

/** How many errors of one file one message names. */
const MAX_ERRORS = 10;
/** Longest message of one error in the text for the agent. */
const MAX_ERROR_LENGTH = 300;

function identity({ code, message }: Diagnostic): string {
  return JSON.stringify([code, message]);
}

function errorLine(file: string, source: string, { line, code, message }: Diagnostic): string {
  const text = message.replaceAll(/\s+/gu, " ").trim();
  const shown = text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text;
  return `${file}:${line} ${shown} (${[source, code].filter(Boolean).join(" ")})`;
}

/** Whether a result names a problem. */
function hasFindings(result: IdeDiagnosticResult): boolean {
  return (
    result.status !== "pending" && result.status !== "unavailable" && result.diagnostics.length > 0
  );
}

async function waitAtMost(work: Promise<unknown>, milliseconds: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
