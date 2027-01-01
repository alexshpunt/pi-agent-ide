import { spawn as spawnProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { ResolvedSshSource } from "#src/backend/registry.ts";
import { targetOs } from "#src/backend/ssh-transport.ts";
import { sshNativePath } from "#src/backend/native-path.ts";
import { remoteShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { resolveHerdrMachine } from "#src/plugins/pi-agent-ide-terminal/src/herdr-machine.ts";
import {
  CoreConnectionLost,
  CoreRpcError,
} from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";
import {
  missedOutput,
  rowsText,
  terminalRows,
  type TerminalRows,
} from "#src/plugins/pi-agent-ide-terminal/src/missed-output.ts";
import {
  attachAdopted,
  listAdoptionCandidates,
  readFinished,
} from "#src/plugins/pi-agent-ide-terminal/src/core-adoption.ts";
import { TerminalTextStream } from "#src/plugins/pi-agent-ide-terminal/src/terminal-text.ts";
import { preserveUnixPtyOutput } from "#src/plugins/pi-agent-ide-terminal/src/unix-pty-output.ts";
import {
  HerdrTerminal,
  CoreCapabilityMismatch,
  type HerdrShellLabel,
  type CoreBackend,
  type CoreConnection,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";

import type { Terminal as XtermTerminal } from "@xterm/headless";
import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions } from "node-pty";

import type {
  ShellProfile,
  TerminalExecutionOrigin,
  TerminalSession,
  TerminalSessionSnapshot,
  TerminalWaitOutcomeReason,
} from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

const require = createRequire(import.meta.url);
const MAX_OUTPUT_CHARS = 1_000_000;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const STOP_GRACE_MS = 2_000;
// An update of Core on a busy machine took 10 seconds, and `circus` itself waits 15 for a new Core.
const CORE_RETURN_MS = 60_000;
const CORE_RETRY_MS = 250;
const OUTPUT_LOST_TEXT = "\r\n[Core terminal output was lost]\r\n";
// Finished sessions keep their output and virtual screen in memory. Bound how many stay so a
// long-lived Pi process does not grow with every command it has ever run.
const MAX_FINISHED_SESSIONS = 50;
const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/u;
const GENERATED_ID = /^[a-f0-9]{12}$/u;

/** Address part after `shell:`: a session name or a generated ID. */
export function isTerminalAddress(value: string): boolean {
  return SESSION_NAME.test(value);
}

/** Explain why a session name cannot be used, or return undefined for a valid name. */
export function terminalNameSyntaxProblem(name: string): string | undefined {
  if (!SESSION_NAME.test(name))
    return "Use 1 to 48 letters, digits, '.', '_' or '-', starting with a letter or digit.";
  if (GENERATED_ID.test(name))
    return "Twelve lowercase hexadecimal characters are reserved for generated addresses.";
  return undefined;
}

/** Drop inaccessible scrollback only after all queued screen writes have been parsed. */
export function compactFinishedScreen(session: TerminalSession): void {
  session.screenReady = session.screenReady.then(() => {
    session.screen.options.scrollback = 0;
  });
}
/** Attach to new or retained managers without changing their class identity across reloads. */
export function compactFinishedScreens(manager: TerminalSessionManager): () => void {
  const unsubscribe = manager.onDidComplete(compactFinishedScreen);
  for (const snapshot of manager.list()) {
    if (snapshot.status === "running" || snapshot.status === "stopping") continue;
    const session = manager.getById(snapshot.id);
    if (session !== undefined) compactFinishedScreen(session);
  }
  return unsubscribe;
}
type SessionListener = (session: TerminalSession) => void;

/** A terminal that already runs: Core paints its screen first. */
interface CoreTakeover {
  /** What the session knew before the connection went, if it is not new. */
  readonly before?: TerminalRows;
  painted(): void;
  /** The connection ended before the screen was complete. */
  failed(): void;
}

/** Owns live PTYs, bounded output, virtual screens, and process-tree termination. */
export class TerminalSessionManager {
  readonly #createId: () => string;
  readonly #sessions = new Map<string, TerminalSession>();
  /** Session names, including sessions whose remote start is still pending, mapped to IDs. */
  readonly #names = new Map<string, string>();
  readonly #changeListeners = new Set<SessionListener>();
  readonly #completionListeners = new Set<SessionListener>();
  readonly #outputLogs = new Map<string, number>();
  /** Each session's text follows its own cursor; sessions kept across reload start a new one. */
  readonly #outputText = new WeakMap<TerminalSession, TerminalTextStream>();
  readonly #pendingStarts = new Map<
    string,
    { readonly abort: AbortController; readonly session: TerminalSession }
  >();
  readonly #remoteCoreDisabled = new Set<string>();
  readonly #remoteCoreNoticed = new Set<string>();
  #disposed = false;

  public constructor(
    createId: () => string = defaultSessionId,
    private readonly coreBackend: CoreBackend = HerdrTerminal,
  ) {
    this.#createId = createId;
  }

  public onDidChange(listener: SessionListener): () => void {
    this.#changeListeners.add(listener);
    return () => this.#changeListeners.delete(listener);
  }

  public onDidComplete(listener: SessionListener): () => void {
    this.#completionListeners.add(listener);
    return () => this.#completionListeners.delete(listener);
  }

  public list(): readonly TerminalSessionSnapshot[] {
    return [...this.#sessions.values()]
      .sort((left, right) => right.startedAt - left.startedAt)
      .map((session) => this.snapshot(session));
  }

  /** Remote starts already owned by this Pi but not yet visible as sessions. */
  public pendingRemoteStarts(sessionId: string): number[] {
    const starts: number[] = [];
    for (const [id, { session }] of this.#pendingStarts) {
      if (!this.#sessions.has(id) && session.origin?.sessionId === sessionId)
        starts.push(session.startedAt);
    }
    return starts;
  }

  /** List sessions owned by one Pi session, plus sessions whose owner is unknown. */
  public listOwnedBy(sessionId: string | undefined): readonly TerminalSessionSnapshot[] {
    return this.list().filter(
      (snapshot) => snapshot.origin === undefined || snapshot.origin.sessionId === sessionId,
    );
  }

  /** Find a session by its current address, with or without the `shell:` prefix. */
  public get(source: string): TerminalSession | undefined {
    const address = normalizeSessionId(source);
    const named = this.#names.get(address);
    if (named !== undefined) return this.#sessions.get(named);
    const session = this.#sessions.get(address);
    return session?.name === undefined ? session : undefined;
  }

  /** Find a session by its generated ID, regardless of its current address. */
  public getById(id: string): TerminalSession | undefined {
    return this.#sessions.get(id);
  }

  /** Explain why a name cannot be given to a session, or return undefined when it is free. */
  public nameProblem(name: string): string | undefined {
    const syntax = terminalNameSyntaxProblem(name);
    if (syntax !== undefined) return syntax;
    if (this.#names.has(name)) return `shell:${name} is already used by another session.`;
    return undefined;
  }

  /** Give a session a new name; its previous address stops resolving. */
  public rename(source: string, name: string): TerminalSession {
    const session = this.required(source);
    if (session.name === name) return session;
    const problem = this.nameProblem(name);
    if (problem !== undefined) throw new Error(`Cannot rename ${session.source}: ${problem}`);
    if (session.name !== undefined) this.#names.delete(session.name);
    this.#names.set(name, session.id);
    session.name = name;
    session.source = `shell:${name}`;
    this.#updateCoreLabel(session);
    this.#emitChanged(session);
    return session;
  }

  public snapshot(session: TerminalSession, now = Date.now()): TerminalSessionSnapshot {
    return {
      id: session.id,
      ...(session.name === undefined ? {} : { name: session.name }),
      source: session.source,
      ...((session.core?.process.address ?? session.herdrTerminal) === undefined
        ? {}
        : { herdrTerminal: session.core?.process.address ?? session.herdrTerminal }),
      ...(session.origin === undefined ? {} : { origin: session.origin }),
      command: session.command,
      cwd: session.cwd,
      shell: session.shell.displayName,
      shellFamily: session.shell.family,
      ...(session.process === undefined ? {} : { pid: session.process.pid }),
      ...(session.remote === undefined
        ? {}
        : {
            remote: {
              target: session.remote.target,
              pid: session.remote.process.pid,
              ...(session.remote.process.identity === undefined
                ? {}
                : { identity: session.remote.process.identity }),
            },
          }),
      background: session.background,
      status: session.status,
      ...(session.userInput ? { userInput: true } : {}),
      ...(session.stoppedByUser ? { stoppedByUser: true } : {}),
      ...(session.waitReason === undefined ? {} : { waitReason: session.waitReason }),
      ...(session.completionReason === undefined
        ? {}
        : { completionReason: session.completionReason }),
      lastActivityAt: session.lastActivityAt,
      idleMs: Math.max(0, now - session.lastActivityAt),
      startedAt: session.startedAt,
      ...(session.endedAt === undefined ? {} : { endedAt: session.endedAt }),
      elapsedMs: (session.endedAt ?? now) - session.startedAt,
      ...(session.exitCode === undefined ? {} : { exitCode: session.exitCode }),
      ...(session.signal === undefined ? {} : { signal: session.signal }),
      ...(session.error === undefined ? {} : { error: session.error }),
      output: session.output,
      outputStart: session.outputStart,
      outputEnd: session.outputStart + session.output.length,
      truncated: session.outputStart > 0,
      fullOutputPath: session.fullOutputPath,
      cols: session.cols,
      rows: session.rows,
    };
  }

  public start(options: {
    readonly origin?: TerminalExecutionOrigin;
    readonly command: string;
    readonly name?: string;
    readonly background: boolean;
    readonly cwd: string;
    readonly shell: ShellProfile;
    readonly cols?: number;
    readonly rows?: number;
  }): TerminalSession {
    const base = this.#createSession(options);
    const { id, cols, rows } = base;
    let process: IPty;
    try {
      const pty = require("node-pty") as {
        spawn(
          executable: string,
          args: string[],
          options: IPtyForkOptions | IWindowsPtyForkOptions,
        ): IPty;
      };
      const ptyOptions: IPtyForkOptions | IWindowsPtyForkOptions = {
        name: "xterm-256color",
        cols,
        rows,
        cwd: options.cwd,
        env: cleanEnvironment(processEnvironment()),
        // The inbox ConPTY never closes the pseudoconsole when the shell exits on its own,
        // leaving one headless conhost.exe per command (microsoft/node-pty#965). The bundled
        // ConPTY releases its console host once the last client exits.
        ...(globalThis.process.platform === "win32" ? { useConptyDll: true } : {}),
      };
      process = pty.spawn(
        options.shell.executable,
        [...options.shell.commandArgs(options.command)],
        ptyOptions,
      );
    } catch (error) {
      const session: TerminalSession = {
        ...base,
        status: "failed",
        endedAt: Date.now(),
        error: errorMessage(error),
      };
      this.#sessions.set(id, session);
      this.#closeOutputLog(id);
      base.resolveCompletion(session);
      queueMicrotask(() => this.#emitCompleted(session));
      return session;
    }

    const session: TerminalSession = { ...base, process };
    this.#sessions.set(id, session);
    process.onData((data) => this.#appendOutput(session, data));
    if (globalThis.process.platform !== "win32") preserveUnixPtyOutput(process);
    // Answer terminal queries such as PowerShell's startup device-attributes probe, which
    // otherwise waits about two seconds for a reply under the bundled ConPTY.
    if (globalThis.process.platform === "win32")
      session.screen.onData((reply) => {
        if (isTerminalStatus(session.status)) return;
        try {
          process.write(reply);
        } catch {}
      });
    process.onExit(({ exitCode, signal }) => {
      if (isTerminalStatus(session.status)) return;
      session.endedAt = Date.now();
      session.exitCode = exitCode;
      if (signal !== 0) session.signal = signal;
      session.status =
        session.status === "stopping" ? "stopped" : exitCode === 0 ? "completed" : "failed";
      if (exitCode === 124 || exitCode === 137) session.completionReason = "timeout";
      this.#closeOutputLog(session.id);
      session.resolveCompletion(session);
      this.#emitChanged(session);
      this.#emitCompleted(session);
    });
    this.#emitChanged(session);
    return session;
  }

  /** Route a configured SSH target through an already configured Core, when safe. */
  public async startRemoteCore(options: {
    readonly origin?: TerminalExecutionOrigin;
    readonly command: string;
    readonly name?: string;
    readonly background: boolean;
    readonly remote: ResolvedSshSource;
    readonly tool: HerdrShellLabel["tool"];
    readonly cols?: number;
    readonly rows?: number;
    readonly signal?: AbortSignal;
  }): Promise<{ session?: TerminalSession; notice?: string }> {
    const target = options.remote.location.target;
    if (!globalThis.process.env.HC_TERMINAL_ID || !options.origin) return {};
    const route = JSON.stringify([options.origin.sessionId, target]);
    const fallback = (): { notice?: string } => {
      if (this.#remoteCoreNoticed.has(route)) return {};
      this.#remoteCoreNoticed.add(route);
      return {
        notice: `Herdr routing is unavailable for ${target}; using SSH instead. This session will not be visible in Herdr.`,
      };
    };
    if (this.#remoteCoreDisabled.has(route)) return fallback();
    const client = await this.coreBackend.connect();
    if (!client) return fallback();
    let match;
    try {
      match = await resolveHerdrMachine(client, options.remote.backend.target);
    } catch {
      client.close();
      return fallback();
    }
    if (!match || match.missingFeatures.length > 0) {
      client.close();
      return fallback();
    }
    const session = await this.startCore({
      ...options,
      cwd: sshNativePath(options.remote.location.path, targetOs(options.remote.backend.target)),
      displayCwd: options.remote.location.source,
      shell: remoteShellProfile(targetOs(options.remote.backend.target)),
      on: match.name,
      remoteRoute: route,
      connection: client,
    });
    if (!session) return fallback();
    return { session };
  }

  /** Probe before starting anything; undefined means the caller may use the native backend. */
  public async startCore(options: {
    readonly origin?: TerminalExecutionOrigin;
    readonly command: string;
    readonly name?: string;
    readonly background: boolean;
    readonly cwd: string;
    readonly shell: ShellProfile;
    readonly tool: HerdrShellLabel["tool"];
    readonly on?: string;
    readonly displayCwd?: string;
    readonly remoteRoute?: string;
    readonly connection?: CoreConnection;
    readonly cols?: number;
    readonly rows?: number;
    readonly signal?: AbortSignal;
  }): Promise<TerminalSession | undefined> {
    const parent = globalThis.process.env.HC_TERMINAL_ID;
    if (!parent || !options.origin) {
      options.connection?.close();
      return undefined;
    }
    const client = options.connection ?? (await this.coreBackend.connect());
    if (!client) return undefined;
    let base: TerminalSession;
    try {
      base = this.#createSession({ ...options, cwd: options.displayCwd ?? options.cwd });
    } catch (error) {
      client.close();
      throw error;
    }
    const startupAbort = new AbortController();
    this.#pendingStarts.set(base.id, { abort: startupAbort, session: base });
    const abort = (): void => startupAbort.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    let session: TerminalSession | undefined;
    try {
      if (startupAbort.signal.aborted) throw new Error("Core terminal start cancelled");
      const label: HerdrShellLabel = {
        version: 1,
        session: base.id,
        agent: options.origin.sessionId,
        tool: options.tool,
        background: base.background,
        started: new Date(base.startedAt).toISOString(),
        command: options.command.slice(0, 200),
        name: base.name ?? null,
        toolCallId: options.origin.toolCallId,
        parentToolCallId: options.origin.parentToolCallId,
      };
      const process = await this.coreBackend.run(client, {
        parent,
        ...(options.on === undefined ? {} : { on: options.on }),
        argv: [options.shell.executable, ...options.shell.commandArgs(options.command)],
        cwd: options.cwd,
        env: options.on === undefined ? cleanEnvironment(processEnvironment()) : {},
        cols: base.cols,
        rows: base.rows,
        label,
      });
      session = { ...base, core: { process, label } };
      const current = session;
      this.#sessions.set(current.id, current);
      this.#listenCore(current);
      if (isAborted(startupAbort.signal)) await this.stop(current.source, "cancelled");
      this.#emitChanged(current);
      return current;
    } catch (error) {
      client.close();
      if (options.remoteRoute !== undefined && error instanceof CoreCapabilityMismatch)
        this.#remoteCoreDisabled.add(options.remoteRoute);
      if (
        options.on !== undefined &&
        session === undefined &&
        error instanceof CoreRpcError &&
        error.kind === "needs_update"
      ) {
        if (base.name !== undefined) this.#names.delete(base.name);
        this.#closeOutputLog(base.id);
        rmSync(base.fullOutputPath, { force: true });
        base.screen.dispose();
        base.resolveCompletion(base);
        return undefined;
      }
      const failed = session ?? base;
      if (!isTerminalStatus(failed.status)) {
        failed.status = session === undefined ? "failed" : "lost";
        failed.endedAt = Date.now();
        failed.error = errorMessage(error);
        this.#sessions.set(failed.id, failed);
        this.#closeOutputLog(failed.id);
        failed.resolveCompletion(failed);
        queueMicrotask(() => this.#emitCompleted(failed));
      }
      return failed;
    } finally {
      options.signal?.removeEventListener("abort", abort);
      this.#pendingStarts.delete(base.id);
    }
  }

  /** Recover this Pi session's Core children without starting their commands again. */
  public async adoptCore(
    agent: string,
    shell: ShellProfile,
    delivered: ReadonlySet<string>,
  ): Promise<void> {
    const parent = globalThis.process.env.HC_TERMINAL_ID;
    if (!parent || this.#disposed) return;
    const listing = await this.coreBackend.connect();
    if (!listing) return;
    try {
      const candidates = await listAdoptionCandidates(listing, parent, agent);
      for (const { record, label } of candidates) {
        if (this.#sessions.has(label.session) || this.#pendingStarts.has(label.session)) continue;
        const client = await this.coreBackend.connect();
        if (!client) throw new Error("Core became unavailable during terminal adoption");
        try {
          const attached =
            record.state === "live" ? await attachAdopted(client, record, parent) : undefined;
          const finished = attached
            ? undefined
            : await readFinished(client, record.address, parent);
          const origin: TerminalExecutionOrigin = {
            sessionId: agent,
            toolCallId: label.toolCallId ?? "",
            parentToolCallId: label.parentToolCallId ?? "",
          };
          const base = this.#createSession({
            id: label.session,
            origin,
            command: label.command,
            ...(label.name === null ? {} : { name: label.name }),
            background: label.background,
            cwd: record.cwd,
            shell,
            startedAt: Date.parse(label.started),
            cols: record.cols,
            rows: record.rows,
          });
          base.completionDelivered = delivered.has(base.id);
          if (attached) {
            const session: TerminalSession = { ...base, core: { process: attached, label } };
            this.#sessions.set(session.id, session);
            let ready = (): void => {};
            const painted = new Promise<void>((resolve) => {
              ready = resolve;
            });
            this.#listenCore(session, {
              painted: ready,
              failed: () => this.#loseCore(session, ready),
            });
            this.#emitChanged(session);
            await painted;
          } else if (finished) {
            const session: TerminalSession = { ...base, herdrTerminal: record.address };
            this.#sessions.set(session.id, session);
            this.#appendOutput(session, finished.text);
            session.endedAt = finished.record.finished_ms ?? Date.now();
            if (finished.record.exit_code != null) session.exitCode = finished.record.exit_code;
            if (finished.record.signal != null && finished.record.signal !== 0)
              session.signal = finished.record.signal;
            session.status = session.exitCode === 0 ? "completed" : "failed";
            if (session.exitCode === 124 || session.exitCode === 137)
              session.completionReason = "timeout";
            this.#closeOutputLog(session.id);
            session.resolveCompletion(session);
            this.#emitChanged(session);
            this.#emitCompleted(session);
            client.close();
          }
        } catch (error) {
          client.close();
          throw error;
        }
      }
    } finally {
      listing.close();
    }
  }

  /** Watch a terminal. A takeover starts with the screen that Core paints of a running one. */
  #listenCore(current: TerminalSession, takeover?: CoreTakeover): void {
    const process = current.core?.process;
    if (!process) throw new Error("Cannot observe a terminal without a Core process");
    let decoder = new StringDecoder("utf8");
    process.listen({
      paint: (bytes) => {
        this.#writeScreen(current, bytes);
        return current.screenReady;
      },
      paintEnd: async () => {
        if (!takeover) return;
        const { before, painted } = takeover;
        takeover = undefined;
        await current.screenReady;
        this.#takeOverOutput(current, before);
        painted();
      },
      data: (bytes) => {
        this.#appendOutput(current, decoder.write(bytes));
        return current.screenReady;
      },
      resize: (cols, rows) => {
        current.cols = cols;
        current.rows = rows;
        current.screenReady = current.screenReady.then(() => current.screen.resize(cols, rows));
      },
      outputLost: () => {
        this.#appendOutput(current, decoder.end());
        decoder = new StringDecoder("utf8");
        this.#appendOutput(current, OUTPUT_LOST_TEXT);
      },
      inputElsewhere: () => {
        if (isTerminalStatus(current.status)) return;
        current.userInput = true;
        current.lastActivityAt = Date.now();
        this.#emitChanged(current);
      },
      inputRejected: () => {
        current.error = "Core rejected terminal input";
        this.#emitChanged(current);
      },
      end: (code, signal) => {
        this.#appendOutput(current, decoder.end());
        this.#endCore(current, code, signal);
        takeover?.painted();
      },
      disconnect: (error) => {
        if (isTerminalStatus(current.status)) return;
        if (takeover) {
          takeover.failed();
          return;
        }
        this.#appendOutput(current, decoder.end());
        if (error instanceof CoreConnectionLost) {
          this.#reconnectCore(current, error);
          return;
        }
        current.error = error.message;
        this.#loseCore(current);
      },
    });
  }

  #endCore(session: TerminalSession, code: number | null, signal: number | null): void {
    if (code !== null) session.exitCode = code;
    if (code === 124 || code === 137) session.completionReason = "timeout";
    if (signal !== null && signal !== 0) session.signal = signal;
    if (
      session.userInput &&
      session.status !== "stopping" &&
      ([1, 2, 15].includes(signal ?? 0) ||
        ((signal === null || signal === 0) && [129, 130, 143].includes(code ?? 0)))
    ) {
      session.stoppedByUser = true;
    }
    this.#finishCore(
      session,
      session.status === "stopping" || session.stoppedByUser
        ? "stopped"
        : code === 0
          ? "completed"
          : "failed",
    );
  }

  #loseCore(session: TerminalSession, done?: () => void): void {
    if (session.status === "stopping") delete session.stoppedByUser;
    this.#finishCore(session, "lost");
    done?.();
  }

  #finishCore(session: TerminalSession, status: TerminalSession["status"]): void {
    if (isTerminalStatus(session.status)) return;
    session.status = status;
    session.endedAt = Date.now();
    this.#closeOutputLog(session.id);
    session.resolveCompletion(session);
    this.#emitChanged(session);
    this.#emitCompleted(session);
  }

  /** The programs run on while Core restarts, so attach to the terminal again when Core is back. */
  #reconnectCore(session: TerminalSession, cause: Error): void {
    const { core } = session;
    if (!core) return;
    const reconnecting = this.#waitForCore(session, cause).finally(() => {
      if (core.reconnecting === reconnecting) delete core.reconnecting;
    });
    core.reconnecting = reconnecting;
  }

  async #waitForCore(session: TerminalSession, cause: Error): Promise<void> {
    await session.screenReady;
    const before = terminalRows(session.screen);
    const deadline = Date.now() + CORE_RETURN_MS;
    while (!this.#disposed && !isTerminalStatus(session.status)) {
      if (await this.#attachAgain(session, before)) return;
      if (Date.now() >= deadline) break;
      await delay(CORE_RETRY_MS);
    }
    if (isTerminalStatus(session.status)) return;
    session.error = cause.message;
    this.#loseCore(session);
  }

  async #attachAgain(session: TerminalSession, before: TerminalRows): Promise<boolean> {
    const parent = globalThis.process.env.HC_TERMINAL_ID;
    const address = session.core?.process.address;
    if (!session.core || !parent || address === undefined) return false;
    const client = await this.coreBackend.connect();
    if (!client) return false;
    try {
      const { cols, rows } = session;
      const process = await attachAdopted(client, { address, cols, rows }, parent);
      const finished = process ? undefined : await readFinished(client, address, parent);
      if (isTerminalStatus(session.status)) {
        client.close();
        return true;
      }
      await session.screenReady;
      session.screen.reset();
      if (process) {
        session.core.process = process;
        const back = await new Promise<boolean>((resolve) => {
          this.#listenCore(session, {
            before,
            painted: () => resolve(true),
            failed: () => resolve(false),
          });
        });
        if (back) this.#updateCoreLabel(session);
        return back;
      }
      client.close();
      if (!finished) return false;
      this.#writeScreen(session, finished.text.replaceAll("\n", "\r\n"));
      await session.screenReady;
      this.#takeOverOutput(session, before);
      this.#endCore(session, finished.record.exit_code ?? null, finished.record.signal ?? null);
      return true;
    } catch {
      client.close();
      return false;
    }
  }

  /** Continue the plain output from a painted screen: all of it, or what came after `before`. */
  #takeOverOutput(session: TerminalSession, before?: TerminalRows): void {
    const after = terminalRows(session.screen);
    const { cursorX: col, cursorY: row } = session.screen.buffer.active;
    this.#outputText.set(session, this.#textStream(session, { row, col }));
    if (before) {
      const missed = missedOutput(before, after);
      this.#appendPlain(session, (missed.gap ? OUTPUT_LOST_TEXT : "") + missed.text);
    } else {
      session.output = "";
      this.#appendPlain(session, rowsText(after.rows));
    }
    this.#emitChanged(session);
  }

  #createSession(options: {
    readonly origin?: TerminalExecutionOrigin;
    readonly command: string;
    readonly name?: string;
    readonly background: boolean;
    readonly cwd: string;
    readonly shell: ShellProfile;
    readonly cols?: number;
    readonly rows?: number;
    readonly id?: string;
    readonly startedAt?: number;
  }): TerminalSession {
    if (this.#disposed) throw new Error("Terminal session manager is closed");
    const id = options.id ?? this.#createId();
    if (!GENERATED_ID.test(id) || this.#sessions.has(id) || this.#pendingStarts.has(id))
      throw new Error("Terminal session IDs must be unique 12-character hexadecimal values");
    const name =
      options.name !== undefined && this.nameProblem(options.name) === undefined
        ? options.name
        : undefined;
    if (name !== undefined) this.#names.set(name, id);
    const fullOutputPath = createOutputLog(id);
    this.#outputLogs.set(id, openSync(fullOutputPath, "a", 0o600));
    const cols = options.cols ?? DEFAULT_COLS;
    const rows = options.rows ?? DEFAULT_ROWS;
    const screen = createScreen(cols, rows);
    let resolveCompletion = (_session: TerminalSession): void => {};
    const completion = new Promise<TerminalSession>((resolve) => {
      resolveCompletion = resolve;
    });
    return {
      id,
      ...(name === undefined ? {} : { name }),
      source: `shell:${name ?? id}`,
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      command: options.command,
      background: options.background,
      cwd: options.cwd,
      shell: options.shell,
      startedAt: options.startedAt ?? Date.now(),
      lastActivityAt: options.startedAt ?? Date.now(),
      cols,
      rows,
      fullOutputPath,
      screen,
      status: "running",
      output: "",
      outputStart: 0,
      screenReady: Promise.resolve(),
      completion,
      resolveCompletion,
      completionDelivered: false,
      staleReminderDelivered: false,
    };
  }

  /** Start remote Bash through the same output, screen, input and session lifetime model. */
  public async startRemote(options: {
    readonly command: string;
    readonly name?: string;
    readonly background: boolean;
    readonly remote: ResolvedSshSource;
    readonly origin?: TerminalExecutionOrigin;
    readonly cols?: number;
    readonly rows?: number;
    readonly signal?: AbortSignal;
  }): Promise<TerminalSession> {
    const shell = remoteShellProfile(targetOs(options.remote.backend.target));
    const base = this.#createSession({ ...options, cwd: options.remote.location.source, shell });
    const startupAbort = new AbortController();
    this.#pendingStarts.set(base.id, { abort: startupAbort, session: base });
    const abortStartup = (): void => startupAbort.abort();
    options.signal?.addEventListener("abort", abortStartup, { once: true });
    if (options.signal?.aborted) abortStartup();
    try {
      const channel = await options.remote.backend
        .startProcess(
          shell.executable,
          shell.commandArgs(options.command),
          options.remote.location.path,
          { pty: { cols: base.cols, rows: base.rows }, signal: startupAbort.signal },
        )
        .finally(() => options.signal?.removeEventListener("abort", abortStartup));
      const session: TerminalSession = {
        ...base,
        remote: { target: options.remote.location.target, process: channel },
      };
      this.#sessions.set(session.id, session);
      const decoder = new StringDecoder("utf8");
      channel.stdout.on("data", (bytes: Buffer) =>
        this.#appendOutput(session, decoder.write(bytes)),
      );
      channel.stderr.resume();
      const finish = (): void => {
        this.#appendOutput(session, decoder.end());
        session.endedAt = Date.now();
        this.#closeOutputLog(session.id);
        session.resolveCompletion(session);
        this.#emitChanged(session);
        this.#emitCompleted(session);
      };
      void channel.completion.then(
        ({ exitCode }) => {
          session.exitCode = exitCode;
          if (exitCode < 0) session.signal = -exitCode;
          session.status =
            session.status === "stopping" ? "stopped" : exitCode === 0 ? "completed" : "failed";
          if (exitCode === 124 || exitCode === 137) session.completionReason = "timeout";
          finish();
        },
        (error: unknown) => {
          session.status = "lost";
          session.error = errorMessage(error);
          finish();
        },
      );
      this.#emitChanged(session);
      return session;
    } catch (error) {
      const session: TerminalSession = {
        ...base,
        status: "failed",
        endedAt: Date.now(),
        error: errorMessage(error),
      };
      this.#sessions.set(session.id, session);
      this.#closeOutputLog(session.id);
      session.resolveCompletion(session);
      queueMicrotask(() => this.#emitCompleted(session));
      return session;
    } finally {
      this.#pendingStarts.delete(base.id);
    }
  }

  public async wait(sourceOrId: string, signal?: AbortSignal): Promise<TerminalSession> {
    const session = this.required(sourceOrId);
    if (isTerminalStatus(session.status)) return session;
    if (signal?.aborted === true) {
      await this.stop(session.source, "cancelled");
      return session;
    }
    return await new Promise<TerminalSession>((resolve, reject) => {
      const onAbort = (): void => {
        void this.stop(session.source, "cancelled").then(resolve, reject);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      session.completion.then((completed) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(completed);
      }, reject);
    });
  }

  /** Wait for foreground completion, preserving a live PTY when the wait must return early. */
  public async waitForForeground(
    sourceOrId: string,
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs: number;
      readonly interactiveDelayMs?: number;
    },
  ): Promise<{ readonly session: TerminalSession; readonly reason?: TerminalWaitOutcomeReason }> {
    const session = this.required(sourceOrId);
    if (isTerminalStatus(session.status)) return { session };
    const interactiveDelayMs = options.interactiveDelayMs ?? 3_000;

    return await new Promise((resolve) => {
      let settled = false;
      let interactiveSince: number | undefined;
      const finish = (reason?: TerminalWaitOutcomeReason): void => {
        if (settled) return;
        if (reason !== undefined && isTerminalStatus(session.status)) reason = undefined;
        settled = true;
        clearTimeout(timeout);
        clearInterval(interactive);
        options.signal?.removeEventListener("abort", onAbort);
        if (reason !== undefined) {
          session.background = true;
          this.#updateCoreLabel(session);
          if (reason !== "aborted") session.waitReason = reason;
          this.#emitChanged(session);
        }
        resolve({ session, ...(reason === undefined ? {} : { reason }) });
      };
      const onAbort = (): void => finish("aborted");
      const timeout = setTimeout(() => finish("timeout"), options.timeoutMs);
      const interactive = setInterval(
        () => {
          if (!looksInteractive(session)) {
            interactiveSince = undefined;
            return;
          }
          interactiveSince ??= Date.now();
          if (Date.now() - interactiveSince >= interactiveDelayMs) finish("interactive");
        },
        Math.min(100, Math.max(10, interactiveDelayMs / 2)),
      );
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted === true) onAbort();
      void session.completion.then(() => finish());
    });
  }

  /** Wait for PTY output triggered by input to settle before capturing the screen. */
  public async waitForOutputAfter(session: TerminalSession, previousEnd: number): Promise<void> {
    const deadline = Date.now() + 300;
    let lastEnd = previousEnd;
    let changedAt: number | undefined;
    while (Date.now() < deadline) {
      const currentEnd = session.outputStart + session.output.length;
      if (currentEnd !== lastEnd) {
        lastEnd = currentEnd;
        changedAt = Date.now();
        await session.screenReady;
      } else if (changedAt !== undefined && Date.now() - changedAt >= 40) {
        return;
      }
      await delay(10);
    }
    await session.screenReady;
  }
  /** Capture the current virtual terminal viewport as plain text rows. */
  public screenRows(session: TerminalSession): readonly string[] {
    const buffer = session.screen.buffer.active;
    return Array.from({ length: session.rows }, (_, row) =>
      (buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "").trimEnd(),
    );
  }

  /** Return the densest changed screen region, marking the cursor when it is inside. */
  public screenChangeRegion(
    session: TerminalSession,
    before: readonly string[],
    count = 6,
  ): { readonly lines: readonly string[]; readonly startRow: number } {
    const after = this.screenRows(session);
    const size = Math.max(1, Math.min(session.rows, count));
    let bestStart = Math.max(0, session.screen.buffer.active.cursorY - Math.floor(size / 2));
    let bestScore = -1;
    for (let start = 0; start <= session.rows - size; start += 1) {
      let score = 0;
      for (let row = start; row < start + size; row += 1) {
        const previous = before[row] ?? "";
        const current = after[row] ?? "";
        const introduced = current.length > 0 && !before.includes(current);
        const removed = previous.length > 0 && current.length === 0;
        if (previous !== current && (introduced || removed)) score += 1;
      }
      if (score > bestScore) {
        bestScore = score;
        bestStart = start;
      }
    }
    const cursor = session.screen.buffer.active;
    const lines = after.slice(bestStart, bestStart + size).map((text, index) => {
      const row = bestStart + index;
      if (row !== cursor.cursorY) return text;
      const padded = text.padEnd(cursor.cursorX, " ");
      return `${padded.slice(0, cursor.cursorX)}▌${padded.slice(cursor.cursorX)}`;
    });
    return { lines, startRow: bestStart };
  }

  public screenChangeWindow(
    session: TerminalSession,
    before: readonly string[],
    count = 6,
  ): readonly string[] {
    return this.screenChangeRegion(session, before, count).lines;
  }
  /** Return the latest meaningful rows from the current virtual terminal screen. */
  public screenTail(session: TerminalSession, count = session.rows): readonly string[] {
    const buffer = session.screen.buffer.active;
    const firstRow = Math.max(0, buffer.baseY);
    const lines: string[] = [];
    for (let row = 0; row < session.rows; row += 1) {
      const line = buffer
        .getLine(firstRow + row)
        ?.translateToString(true)
        .trimEnd();
      if (line !== undefined && line.length > 0) lines.push(line);
    }
    return lines.slice(-Math.max(0, count));
  }
  /** Record that the agent inspected a live terminal session. */
  public markInspected(sourceOrId: string): void {
    const session = this.required(sourceOrId);
    if (session.status !== "running") return;
    session.lastActivityAt = Date.now();
    this.#emitChanged(session);
  }

  /** Deliver input locally or await its remote OS acknowledgement. */
  public write(sourceOrId: string, data: string): void | Promise<void> {
    const session = this.requiredRunning(sourceOrId);
    if (session.core?.reconnecting)
      return session.core.reconnecting.then(() => this.write(sourceOrId, data));
    if (session.core) return session.core.process.write(data);
    if (session.remote) {
      return session.remote.process.write(Buffer.from(data)).catch((error: unknown) => {
        session.error = errorMessage(error);
        this.#emitChanged(session);
        throw error;
      });
    }
    session.process?.write(data);
  }

  public sendKeys(sourceOrId: string, keys: string): void | Promise<void> {
    return this.write(sourceOrId, encodeTerminalKeys(keys));
  }

  public async stop(
    sourceOrId: string,
    finalStatus: "stopped" | "cancelled" = "stopped",
    byUser = false,
  ): Promise<TerminalSession> {
    const session = this.required(sourceOrId);
    if (isTerminalStatus(session.status)) return session;
    session.status = "stopping";
    if (byUser) session.stoppedByUser = true;
    this.#emitChanged(session);
    try {
      await terminateProcessTree(session, false);
    } catch (error) {
      if (isTerminalStatus(session.status)) return session;
      session.status = "running";
      if (byUser) delete session.stoppedByUser;
      session.error = errorMessage(error);
      this.#emitChanged(session);
      throw error;
    }
    const graceful = await Promise.race([
      session.completion.then(() => true),
      delay(STOP_GRACE_MS).then(() => false),
    ]);
    await session.core?.reconnecting;
    if (!graceful && session.core && !isTerminalStatus(session.status)) {
      session.core.process.close();
      delete session.stoppedByUser;
      session.status = "lost";
      session.error = "Core did not confirm that the terminal stopped";
      session.endedAt = Date.now();
      this.#closeOutputLog(session.id);
      session.resolveCompletion(session);
      this.#emitCompleted(session);
      this.#emitChanged(session);
      return session;
    }
    if (!graceful && !session.core) {
      await terminateProcessTree(session, true);
      await Promise.race([session.completion, delay(1_000)]);
    }
    if (!isTerminalStatus(session.status)) {
      session.status = finalStatus;
      session.endedAt = Date.now();
      this.#closeOutputLog(session.id);
      session.resolveCompletion(session);
      this.#emitCompleted(session);
    }
    if (finalStatus === "cancelled") session.status = "cancelled";
    this.#emitChanged(session);
    return session;
  }

  /** Terminate a live process if needed, dispose its screen, and forget the session. */
  public async delete(sourceOrId: string): Promise<void> {
    const session = this.required(sourceOrId);
    session.completionDelivered = true;
    await this.stop(session.source);
    session.screen.dispose();
    this.#closeOutputLog(session.id);
    rmSync(session.fullOutputPath, { force: true });
    this.#forget(session);
    this.#emitChanged(session);
  }
  public async screenLines(sourceOrId: string): Promise<readonly string[]> {
    const session = this.required(sourceOrId);
    await session.screenReady;
    const buffer = session.screen.buffer.active;
    const lines: string[] = [];
    const start = Math.max(0, buffer.baseY);
    for (let row = start; row < start + session.rows; row += 1) {
      lines.push(buffer.getLine(row)?.translateToString(true) ?? "");
    }
    return lines;
  }

  public cursor(sourceOrId: string): { readonly x: number; readonly y: number } {
    const session = this.required(sourceOrId);
    return { x: session.screen.buffer.active.cursorX, y: session.screen.buffer.active.cursorY };
  }

  public async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const pending = [...this.#pendingStarts.values()];
    for (const start of pending) start.abort.abort();
    await Promise.all(pending.map((start) => start.session.completion));
    await Promise.all(
      [...this.#sessions.values()]
        .filter((session) => !isTerminalStatus(session.status))
        .map((session) => this.stop(session.source)),
    );
    for (const session of this.#sessions.values()) {
      session.screen.dispose();
      this.#closeOutputLog(session.id);
    }
    this.#changeListeners.clear();
    this.#completionListeners.clear();
  }

  private required(sourceOrId: string): TerminalSession {
    const session = this.get(sourceOrId);
    if (session === undefined) throw new Error(`Unknown terminal session ${sourceOrId}`);
    return session;
  }

  private requiredRunning(sourceOrId: string): TerminalSession {
    const session = this.required(sourceOrId);
    if (session.status !== "running") {
      throw new Error(
        `Terminal session ${session.source} is ${session.status}; input is unavailable`,
      );
    }
    return session;
  }

  #writeScreen(session: TerminalSession, data: string | Uint8Array): void {
    session.screenReady = session.screenReady.then(
      () => new Promise<void>((resolve) => session.screen.write(data, resolve)),
    );
  }

  #updateCoreLabel(session: TerminalSession): void {
    if (!session.core) return;
    const label = {
      ...session.core.label,
      name: session.name ?? null,
      background: session.background,
    };
    session.core.label = label;
    void session.core.process.updateLabel(label).catch((error: unknown) => {
      // The label goes to Core again after the connection is back.
      if (session.core?.reconnecting) return;
      session.error = errorMessage(error);
      this.#emitChanged(session);
    });
  }

  #appendOutput(session: TerminalSession, data: string): void {
    session.lastActivityAt = Date.now();
    let text = this.#outputText.get(session);
    if (!text) {
      text = this.#textStream(session);
      this.#outputText.set(session, text);
    }
    this.#appendPlain(session, text.write(data));
    this.#writeScreen(session, data);
    this.#emitChanged(session);
  }

  #textStream(
    { screen }: TerminalSession,
    start?: { readonly row: number; readonly col: number },
  ): TerminalTextStream {
    return new TerminalTextStream(() => ({ cols: screen.cols, rows: screen.rows }), start);
  }

  #appendPlain(session: TerminalSession, plain: string): void {
    const descriptor = this.#outputLogs.get(session.id);
    if (descriptor !== undefined) writeSync(descriptor, plain);
    session.output += plain;
    if (session.output.length > MAX_OUTPUT_CHARS) {
      const removed = session.output.length - MAX_OUTPUT_CHARS;
      session.output = session.output.slice(removed);
      session.outputStart += removed;
    }
  }

  #closeOutputLog(id: string): void {
    const descriptor = this.#outputLogs.get(id);
    if (descriptor === undefined) return;
    closeSync(descriptor);
    this.#outputLogs.delete(id);
  }

  #emitChanged(session: TerminalSession): void {
    for (const listener of this.#changeListeners) listener(session);
  }

  #emitCompleted(session: TerminalSession): void {
    for (const listener of this.#completionListeners) listener(session);
    this.#evictFinishedSessions();
  }

  /**
   * Forget the oldest finished sessions beyond the retention bound. Their full-output logs stay
   * on disk; background sessions whose completion was not delivered yet are kept.
   */
  #evictFinishedSessions(): void {
    const finished = [...this.#sessions.values()]
      .filter((session) => isTerminalStatus(session.status))
      .sort((left, right) => (right.endedAt ?? 0) - (left.endedAt ?? 0));
    for (const session of finished.slice(MAX_FINISHED_SESSIONS)) {
      if (session.background && !session.completionDelivered) continue;
      session.screen.dispose();
      this.#closeOutputLog(session.id);
      this.#forget(session);
    }
  }

  #forget(session: TerminalSession): void {
    this.#sessions.delete(session.id);
    if (session.name !== undefined && this.#names.get(session.name) === session.id)
      this.#names.delete(session.name);
  }
}

function looksInteractive(session: TerminalSession): boolean {
  if (session.status !== "running") return false;
  const buffer = session.screen.buffer.active;
  const line =
    buffer
      .getLine(buffer.baseY + buffer.cursorY)
      ?.translateToString(true)
      .trimEnd() ?? "";
  return (
    /\[[^\]\n]{1,20}(?:\/[^\]\n]{1,20})+\]\s*[:?>]?\s*$/iu.test(line) ||
    /(?:choose|select|enter|password|confirm|continue|proceed)[^\n]{0,60}[:?]\s*$/iu.test(line) ||
    /^(?:❯|›)\s+\S/u.test(line)
  );
}

function createScreen(cols: number, rows: number): XtermTerminal {
  const { Terminal } = require("@xterm/headless") as {
    Terminal: new (options: {
      cols: number;
      rows: number;
      scrollback: number;
      allowProposedApi: boolean;
    }) => XtermTerminal;
  };
  return new Terminal({ cols, rows, scrollback: 2_000, allowProposedApi: true });
}

function defaultSessionId(): string {
  return randomUUID().replaceAll("-", "").slice(0, 12);
}
function normalizeSessionId(sourceOrId: string): string {
  return sourceOrId.startsWith("shell:") ? sourceOrId.slice("shell:".length) : sourceOrId;
}

function isTerminalStatus(status: TerminalSession["status"]): boolean {
  return status !== "running" && status !== "stopping";
}

function processEnvironment(): Record<string, string | undefined> {
  return process.env;
}

function cleanEnvironment(environment: Record<string, string | undefined>): Record<string, string> {
  return {
    ...Object.fromEntries(
      Object.entries(environment).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    PAGER: "cat",
    GIT_PAGER: "cat",
    SYSTEMD_PAGER: "cat",
    GH_PAGER: "cat",
  };
}

/** Encode named terminal keys and Unix caret control notation as PTY input. */
export function encodeTerminalKeys(value: string): string {
  return value
    .split(/[\s,]+/u)
    .filter(Boolean)
    .map(encodeTerminalKey)
    .join("");
}

function encodeTerminalKey(value: string): string {
  if (/^\^[?@A-Z[\\\]^_]$/iu.test(value)) {
    const character = value.slice(1).toUpperCase();
    return character === "?" ? "\u007f" : String.fromCharCode(character.charCodeAt(0) & 31);
  }

  const parts = value.toLowerCase().split("+");
  const key = parts.pop() ?? "";
  const modifiers = new Set(parts);
  if (
    [...modifiers].some(
      (modifier) => !["ctrl", "control", "alt", "meta", "shift"].includes(modifier),
    )
  ) {
    throw new Error(`Unsupported terminal key ${value}`);
  }
  const ctrl = modifiers.has("ctrl") || modifiers.has("control");
  const alt = modifiers.has("alt") || modifiers.has("meta");
  const shift = modifiers.has("shift");
  if (ctrl && key.length === 1 && /[a-z@[\\\]^_?]/u.test(key)) {
    const character = key.toUpperCase();
    const control =
      character === "?" ? "\u007f" : String.fromCharCode(character.charCodeAt(0) & 31);
    return alt ? `\u001b${control}` : control;
  }

  const simple: Readonly<Record<string, string>> = {
    enter: "\r",
    tab: "\t",
    escape: "\u001b",
    esc: "\u001b",
    backspace: "\u007f",
    home: "\u001b[H",
    end: "\u001b[F",
    delete: "\u001b[3~",
  };
  if (!ctrl && !alt && !shift && simple[key] !== undefined) return simple[key];
  if (alt && !ctrl && !shift && simple[key] !== undefined) return `\u001b${simple[key]}`;

  const finals: Readonly<Record<string, string>> = {
    up: "A",
    down: "B",
    right: "C",
    left: "D",
    home: "H",
    end: "F",
  };
  const final = finals[key];
  if (final !== undefined) {
    if (!ctrl && !alt && !shift) return `\u001b[${final}`;
    const modifier = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);
    return `\u001b[1;${modifier}${final}`;
  }
  if (alt && !ctrl && key.length === 1) return `\u001b${shift ? key.toUpperCase() : key}`;
  throw new Error(`Unsupported terminal key ${value}`);
}

/** A restart of Core can take the stop with it, so ask again when the connection is back. */
async function stopCore(
  session: TerminalSession,
  core: NonNullable<TerminalSession["core"]>,
): Promise<void> {
  for (;;) {
    await core.reconnecting;
    if (isTerminalStatus(session.status)) return;
    try {
      await core.process.stop();
      return;
    } catch (error) {
      if (!core.reconnecting) throw error;
    }
  }
}

async function terminateProcessTree(session: TerminalSession, force: boolean): Promise<void> {
  if (session.core) {
    await stopCore(session, session.core);
    return;
  }
  if (session.remote) {
    await session.remote.process.stop().catch(() => {});
    return;
  }
  const process = session.process;
  if (process === undefined) return;
  if (globalThis.process.platform !== "win32") {
    try {
      globalThis.process.kill(-process.pid, force ? "SIGKILL" : "SIGTERM");
      return;
    } catch {
      try {
        process.kill(force ? "SIGKILL" : "SIGTERM");
      } catch {}
      return;
    }
  }
  await new Promise<void>((resolve) => {
    const child = spawnProcess(
      "taskkill.exe",
      ["/PID", String(process.pid), "/T", ...(force ? ["/F"] : [])],
      { windowsHide: true, stdio: "ignore" },
    );
    child.once("error", () => resolve());
    child.once("exit", () => resolve());
  });
}

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createOutputLog(id: string): string {
  const directory = path.join(os.tmpdir(), `pi-agent-ide-terminal-${process.pid}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return path.join(directory, `${id}.log`);
}
