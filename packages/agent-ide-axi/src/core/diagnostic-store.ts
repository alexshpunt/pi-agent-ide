import { readFile } from "node:fs/promises";
import path from "node:path";
import { logDiagnostic } from "#src/api/diagnostic-log.ts";
import { resolveCodeViewPath } from "#src/code-view/reference.ts";

import type {
  IdeAffectedFile,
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
  /**
   * The agent did not change this file: it uses something that the agent changed. Nobody checked
   * it before, so an error can be older than the edit.
   */
  readonly isAffected?: true;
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
  /** The running or last check of each source. A new check of the same text stops it. */
  readonly checks: Map<string, AbortController>;
  /** Text before the edits whose effect on other files is not known yet. */
  uncheckedSince?: string;
  /** Set when only an edit of another file made us check this one. */
  affected?: Pick<IdeAffectedFile, "removedNames">;
}

/** Session-owned background checks shared by reads and compact agent notifications. */
export class DiagnosticStore {
  private readonly files = new Map<string, FileState>();
  private readonly dirty = new Set<FileState>();
  private readonly sent = new Map<string, string>();
  /** Errors of each source that the agent knows, for each file. */
  private readonly known = new Map<string, Map<string, readonly string[]>>();
  /** The files that the last edits of each file can have broken. */
  private readonly affectedBy = new Map<string, ReadonlyMap<string, IdeAffectedFile>>();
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

  /**
   * Schedule final edit text without waiting for a diagnostic provider. With the text before the
   * edit, the files that the edit can break are checked after this one.
   */
  schedule(
    filePath: string,
    content: string,
    {
      cwd,
      parentToolCallId,
      before,
    }: ToolContext & { readonly parentToolCallId?: string; readonly before?: string },
  ): void {
    if (this.disposed) return;
    const key = this.key(filePath, cwd);
    const uncheckedSince = this.files.get(key)?.uncheckedSince ?? before;
    const state = this.ensure(filePath, content, cwd, parentToolCallId);
    if (uncheckedSince === undefined || state.uncheckedSince !== undefined) return;
    if (uncheckedSince === content && !this.affectedBy.has(key)) return;
    state.uncheckedSince = uncheckedSince;
    // Their findings are about the text before this edit.
    for (const file of this.affectedBy.get(key)?.keys() ?? []) {
      const affected = this.files.get(this.key(file, cwd));
      if (affected?.affected) this.dirty.delete(affected);
    }
    void this.checkAffected(state, uncheckedSince).catch((error: unknown) => {
      // The next edit stops this check and does its work.
      if (this.active(state)) logDiagnostic(error);
    });
  }

  /** Check the files that an edit can break, after the edited file itself. */
  private async checkAffected(state: FileState, before: string): Promise<void> {
    await Promise.all(state.jobs);
    const key = this.key(state.filePath, state.cwd);
    // An earlier edit can have broken a file that this edit repairs.
    const files = new Map(
      [...(this.affectedBy.get(key) ?? [])].filter(([file]) =>
        [...(this.files.get(this.key(file, state.cwd))?.results.values() ?? [])].some(
          ({ status, diagnostics }) => status === "pending" || diagnostics.length > 0,
        ),
      ),
    );
    for (const source of this.sources) {
      if (!this.active(state)) return;
      if (!source.affectedFiles || state.results.get(source.id)?.status === "unavailable") continue;
      const affected = await source.affectedFiles(state.filePath, {
        cwd: state.cwd,
        before,
        after: state.content,
        signal: AbortSignal.any([
          state.controller.signal,
          AbortSignal.timeout(this.options.checkTimeoutMs ?? 30_000),
        ]),
      });
      for (const file of affected) files.set(file.filePath, file);
      if (!this.active(state)) return;
      this.affectedBy.set(key, files);
      state.uncheckedSince = undefined;
      for (const file of files.values()) await this.checkAgain(file, source, state);
    }
  }

  /** Check a file again whose text did not change, because a file that it uses did. */
  private async checkAgain(
    { filePath, removedNames }: IdeAffectedFile,
    source: IdeDiagnosticSource,
    { cwd, parentToolCallId, controller }: FileState,
  ): Promise<void> {
    // The file can be gone since the search.
    const content = await this.readText(filePath, cwd, controller.signal).catch(() => undefined);
    if (content === undefined || controller.signal.aborted) return;
    const known = this.files.get(this.key(filePath, cwd));
    const affected = removedNames === undefined ? {} : { removedNames };
    if (known?.content === content) {
      if (known.affected) known.affected = affected;
      this.enqueue(known, source);
    } else {
      const state = this.replace(filePath, content, cwd, parentToolCallId);
      state.affected = affected;
      this.enqueue(state, source);
    }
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
      const key = this.key(state.filePath, state.cwd);
      const isAffected = state.affected !== undefined && !this.known.has(key);
      const results = [...state.results.values()]
        .map((result) => (isAffected ? causedByEdit(result, state) : result))
        .filter(hasFindings);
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
        ...(isAffected ? { isAffected } : {}),
      });
    }
    return notifications;
  }

  /** The errors that no earlier delivery named. An edit moves lines, so the line does not count. */
  private newErrors(key: string, file: string, results: readonly IdeDiagnosticResult[]): string {
    const known = this.knownIn(key);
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

  private knownIn(key: string): Map<string, readonly string[]> {
    const known = this.known.get(key) ?? new Map<string, readonly string[]>();
    this.known.set(key, known);
    return known;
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
    this.affectedBy.clear();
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
    state.checks.get(source.id)?.abort();
    const controller = new AbortController();
    state.checks.set(source.id, controller);
    const job = new Promise<void>((resolve) => {
      this.queue.push(async () => {
        try {
          await this.check(state, source, controller);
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
    if (previous?.content === content) {
      // A check that another file caused has asked only some of the sources.
      for (const source of this.sources)
        if (!previous.results.has(source.id)) this.enqueue(previous, source);
      return previous;
    }
    const state = this.replace(filePath, content, cwd, parentToolCallId);
    if (this.sources.length === 0)
      state.results.set("diagnostics", {
        source: "diagnostics",
        status: "unavailable",
        diagnostics: [],
        reason: "No diagnostic sources registered",
      });
    for (const source of this.sources) this.enqueue(state, source);
    return state;
  }

  /** Put the state of a new text in the place of the previous one, without checks. */
  private replace(
    filePath: string,
    content: string,
    cwd: string,
    parentToolCallId?: string,
  ): FileState {
    const key = this.key(filePath, cwd);
    const previous = this.files.get(key);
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
      checks: new Map(),
    };
    this.files.set(key, state);
    this.dirty.add(state);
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
      this.knownIn(this.key(state.filePath, state.cwd)).set(result.source, []);
    const findings = [...state.results.values()].some(hasFindings);
    if (!findings) this.sent.delete(this.key(state.filePath, state.cwd));
    for (const listener of this.changeListeners) listener(state.cwd, findings);
  }

  private async check(
    state: FileState,
    source: IdeDiagnosticSource,
    controller: AbortController,
  ): Promise<void> {
    if (!(await this.isCurrent(state))) return;
    const isLatest = () => state.checks.get(source.id) === controller;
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
      if (isLatest()) await this.publish(state, source.id, result);
    } catch (error) {
      if (!isLatest()) return;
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

/**
 * The errors of an affected file that its edit can have caused, without its other findings. An
 * error about a removed name has the name in its message or, such as "unresolved import", in its line.
 */
function causedByEdit(
  result: IdeDiagnosticResult,
  { affected, content }: FileState,
): IdeDiagnosticResult {
  const names = affected?.removedNames;
  const lines = content.split("\n");
  const isCaused = ({ severity, line, message }: Diagnostic) => {
    if (severity !== "error") return false;
    if (names === undefined) return true;
    const words = new Set(`${message}\n${lines[line - 1] ?? ""}`.match(/[\p{L}\p{N}_$]+/gu));
    return names.some((name) => words.has(name));
  };
  return { ...result, diagnostics: result.diagnostics.filter(isCaused) };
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
