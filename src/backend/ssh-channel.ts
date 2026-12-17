import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough, type Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { trackToolCleanup } from "pi-agent-resource";

import { remoteLocation } from "./identity.ts";
import {
  sshAuthenticated,
  sshConnectionLossReason,
  sshConnectionLossTransient,
  sshMasterConnectionLossReason,
  type SshConnectionLoss,
} from "./ssh-connection-loss.ts";
import { SshBackendError, type SshTarget, type BackendOperationContext } from "./ssh.ts";
import {
  interpreterCandidates,
  sshBootstrapCommand,
  sshBootstrapInput,
  sshFailureCode,
  sshWorkerBundle,
  systemSshArguments,
  targetOs,
  validateSshTarget,
  WORKER_HANDSHAKE,
  type SshCommand,
} from "./ssh-transport.ts";
import { directSshRoute, sshRoute } from "./ssh-master.ts";

const handshakeMarker = Buffer.from(WORKER_HANDSHAKE, "ascii");
const handshakeSchema = Type.Object({ platform: Type.String(), accepted: Type.Boolean() });
const frameSchema = Type.Union([
  Type.Object({
    kind: Type.Literal("ready"),
    pid: Type.Integer({ minimum: 1 }),
    identity: Type.Optional(Type.String({ pattern: "^[a-f0-9-]+:[0-9]+$" })),
  }),
  Type.Object({ kind: Type.Literal("ack"), id: Type.Integer({ minimum: 1 }) }),
  Type.Object({
    kind: Type.Union([Type.Literal("stdout"), Type.Literal("stderr")]),
    bytes: Type.String({ maxLength: 32768 }),
  }),
  Type.Object({ kind: Type.Literal("exit"), exitCode: Type.Integer() }),
  Type.Object({
    kind: Type.Literal("error"),
    code: Type.String({ pattern: "^[A-Z][A-Z0-9_]*$" }),
    effect: Type.Union([Type.Literal("not-applied"), Type.Literal("unknown")]),
  }),
]);
type Frame = Static<typeof frameSchema>;
/** Input bytes per frame; the worker's CHUNK_SIZE. */
const INPUT_FRAME_BYTES = 16384;
/** Input frames the worker holds before it acknowledges them; its INPUT_WINDOW. */
const INPUT_WINDOW_FRAMES = 128;
/** Input bytes queued or unacknowledged: two 1 MiB writes, which fill INPUT_WINDOW_FRAMES. */
const INPUT_QUEUE_BYTES = INPUT_WINDOW_FRAMES * INPUT_FRAME_BYTES;

/** Service startup and optional remote terminal dimensions. */
export interface SshProcessContext extends BackendOperationContext {
  readonly pty?: { readonly cols: number; readonly rows: number };
  /** Overrides the target environment for this command; the host environment is never forwarded. */
  readonly env?: Readonly<Record<string, string>>;
  /** The command exits once its input ends. On a stop or a lost connection, a Windows target
   * closes its input and kills it only after a grace period, so it can remove temporary files.
   * POSIX targets always send SIGTERM first and need no flag. */
  readonly gracefulStop?: boolean;
  /** Skip the IDE-managed master; the user's OpenSSH configuration remains in effect. */
  readonly direct?: boolean;
}
/** Exact remote process streams. Drain both output streams while the channel is running. */
export interface SshProcessChannel {
  /** Canonical remote cwd and remote process leader, never the local SSH transport PID. */
  readonly source: string;
  readonly pid: number;
  /** Native process creation identity; absent when the target cannot report it. */
  readonly identity?: string;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly completion: Promise<{ readonly exitCode: number }>;
  /** Deliver bytes in order; resolves only after the remote OS accepts all bytes. */
  write(bytes: Uint8Array): Promise<void>;
  /** Close remote stdin after all queued writes. */
  end(): Promise<void>;
  /** Resize a remote PTY; pipe channels reject this operation without changing the process. */
  resize(cols: number, rows: number): Promise<void>;
  /** Reap the owned group and report its actual exit. Cancellation still rejects completion. */
  stop(): Promise<{ readonly exitCode: number }>;
}

// Interpreter that last reached the worker handshake, per OpenSSH destination.
const interpreters = new Map<string, string>();

/** Start a transient framed channel. timeoutMs bounds startup, not the service lifetime.
 * A string command runs an executable; a Python program runs with the worker's interpreter.
 */
export async function startSshProcess(
  target: SshTarget,
  command: SshCommand,
  args: readonly string[],
  cwd: string,
  context: SshProcessContext = {},
): Promise<SshProcessChannel> {
  validateSshTarget(target);
  if (context.pty) validateDimensions(context.pty.cols, context.pty.rows);
  const os = targetOs(target);
  const source = remoteLocation(target.id, cwd, os).source;
  const timeout = context.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeout) || timeout <= 0)
    throw new TypeError("SSH startup deadline must be positive");
  context.signal?.throwIfAborted();
  const bootstrap = sshBootstrapInput(os, await sshWorkerBundle(os, "channel"));
  context.signal?.throwIfAborted();
  const request = JSON.stringify({
    ...(typeof command === "string" ? { command } : { python: command.python }),
    args,
    cwd,
    ...(context.pty ? { pty: context.pty } : {}),
    ...(context.env === undefined ? {} : { env: context.env }),
    ...(context.gracefulStop === true ? { gracefulStop: true } : {}),
  });
  // Initial argv is separate from the small interactive control frames.
  if (Buffer.byteLength(request) > 48 * 1024 * 1024)
    throw new SshBackendError("FRAME_LIMIT", source, "not-applied");
  const destination = `${target.host}\0${target.configFile ?? ""}`;
  const known = interpreters.get(destination);
  const candidates = [
    ...(known === undefined ? [] : [known]),
    ...interpreterCandidates(os).filter((candidate) => candidate !== known),
  ];
  // One deadline bounds every attempt, including the wait for a master and reconnections.
  const deadline = performance.now() + timeout;
  let multiplex = context.direct !== true;
  let retries = 0;
  for (let index = 0; index < candidates.length;) {
    const interpreter = candidates[index] ?? "";
    const attempt = multiplex
      ? await sshRoute(target, Math.max(1, deadline - performance.now()), context.signal)
      : directSshRoute;
    if (context.signal?.aborted) {
      attempt.release();
      context.signal.throwIfAborted();
    }
    // Windows OpenSSH blocks on synchronous pipes when it runs outside an interactive desktop
    // session, for example under another SSH server: it stalls at startup or never exits.
    // Overlapped pipes avoid that; on other platforms they are ordinary pipes.
    const child = spawn(
      "ssh",
      systemSshArguments(target, sshBootstrapCommand(interpreter), attempt.options),
      { stdio: "overlapped" },
    );
    child.once("close", () => attempt.release());
    child.once("error", () => attempt.release());
    const channel = new ProcessChannel(
      child,
      source,
      context.pty !== undefined,
      interpreter,
      context.signal,
      attempt.masterDiagnostics,
    );
    const timer = setTimeout(
      () => channel.cancel("TIMEOUT"),
      Math.max(1, deadline - performance.now()),
    );
    try {
      const sent = channel.sendInitial(bootstrap, request);
      void sent.catch(() => {});
      // A failed write is reported through startup, which carries the classified close.
      await channel.ready;
      await sent;
      interpreters.set(destination, interpreter);
      return channel;
    } catch (error) {
      // Nothing ran before the handshake, so a new connection or another interpreter cannot
      // repeat an effect. A master that failed mid-start is retried once directly.
      if (attempt.options.length > 0 && channel.transportLost && !context.signal?.aborted) {
        multiplex = false;
        continue;
      }
      // The network may let the next connection through after a short pause.
      if (channel.reconnectable && retries < CONNECTION_RETRY_DELAYS_MS.length) {
        const pause = CONNECTION_RETRY_DELAYS_MS[retries++] ?? 0;
        if (deadline - performance.now() > pause) {
          const resumed = await delay(pause, true, { signal: context.signal }).catch(() => false);
          if (!resumed) throw new SshBackendError("CANCELLED", source, "not-applied");
          continue;
        }
      }
      if (!channel.interpreterMissing || index === candidates.length - 1) throw error;
      index++;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new SshBackendError("DEPENDENCY_UNAVAILABLE", source, "not-applied");
}

/** Pauses before reconnecting after the network breaks a connection that was being set up. */
const CONNECTION_RETRY_DELAYS_MS = [1000, 2000] as const;

function validateDimensions(cols: number, rows: number): void {
  if (![cols, rows].every((value) => Number.isSafeInteger(value) && value > 0 && value <= 1000))
    throw new TypeError("PTY dimensions must be integers between 1 and 1000");
}
class ProcessChannel implements SshProcessChannel {
  readonly stdout = new PassThrough({ highWaterMark: 65536 });
  readonly stderr = new PassThrough({ highWaterMark: 65536 });
  readonly completion: Promise<{ readonly exitCode: number }>;
  readonly ready: Promise<void>;
  readonly #acks = new Map<number, { resolve(): void; reject(error: Error): void }>();
  readonly #blocked = new Set<PassThrough>();
  #resolveReady!: () => void;
  #rejectReady!: (error: Error) => void;
  #resolveCompletion!: (result: { exitCode: number }) => void;
  #rejectCompletion!: (error: Error) => void;
  #buffer = Buffer.alloc(0);
  #diagnostics = "";
  /** OpenSSH reports how a connection ended last, after any startup noise in #diagnostics. */
  #diagnosticsTail = "";
  readonly #attemptStartedAt = performance.now();
  #lastReceivedAt: number | undefined;
  #stopUnconfirmed = false;
  #connection: SshConnectionLoss | undefined;
  #failure: string | undefined;
  #failureEffect: SshBackendError["effect"] | undefined;
  #requested = false;
  #handshake = false;
  #transportCode: string | undefined;
  #started = false;
  #pid = 0;
  #identity: string | undefined;
  #closed = false;
  #ending = false;
  #stopping = false;
  #exitCode: number | undefined;
  #transportExit: number | null | undefined;
  #sequence = 0;
  #queuedBytes = 0;
  /** Settles once every earlier write has sent its frames. */
  #queue: Promise<void> = Promise.resolve();
  /** Settles once every frame sent so far is acknowledged or rejected. */
  #drained: Promise<void> = Promise.resolve();
  #unacknowledgedFrames = 0;
  /** Writes waiting for the worker to acknowledge a frame; woken in order, or all on close. */
  readonly #windowWaiters: (() => void)[] = [];
  #stopTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly child: ChildProcessWithoutNullStreams,
    readonly source: string,
    readonly pty: boolean,
    readonly interpreter: string,
    signal?: AbortSignal,
    /** How the master this process goes through saw its connection end, if there is one. */
    private readonly masterDiagnostics: () => string = () => "",
  ) {
    this.ready = new Promise((resolve, reject) => {
      this.#resolveReady = resolve;
      this.#rejectReady = reject;
    });
    this.completion = new Promise((resolve, reject) => {
      this.#resolveCompletion = resolve;
      this.#rejectCompletion = reject;
    });
    // Callers may consume startup and completion at different times. Preserve rejection without
    // emitting an unhandled rejection before either promise is awaited.
    void this.ready.catch(() => {});
    void this.completion.catch(() => {});
    child.stdout.on("data", (bytes: Buffer) => {
      this.#lastReceivedAt = performance.now();
      this.#buffer = Buffer.concat([this.#buffer, bytes]);
      this.parse();
    });
    child.stderr.on("data", (bytes: Buffer) => {
      const text = bytes.toString();
      if (this.#diagnostics.length < 16384) this.#diagnostics += text;
      this.#diagnosticsTail = (this.#diagnosticsTail + text).slice(-4096);
    });
    child.stdin.on("error", () => {});
    child.once("error", () => {
      this.#failure = "DEPENDENCY_UNAVAILABLE";
    });
    const abort = () => {
      if (this.#closed) return;
      this.#failure ??= "CANCELLED";
      const stopped = this.stop();
      trackToolCleanup(stopped);
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.once("close", (exitCode) => {
      this.#closed = true;
      this.#transportExit = exitCode;
      clearTimeout(this.#stopTimer);
      signal?.removeEventListener("abort", abort);
      const transportCode =
        exitCode !== 0 ? sshFailureCode(exitCode, this.#diagnostics, this.interpreter) : undefined;
      const code =
        this.#failure ??
        // A running worker proves the interpreter; later shell text cannot disprove it.
        (transportCode === "DEPENDENCY_UNAVAILABLE" && this.#handshake
          ? "TRANSPORT_FAILED"
          : (transportCode ?? (this.#exitCode === undefined ? "TRANSPORT_FAILED" : undefined)));
      this.#transportCode = transportCode;
      if (code === "TRANSPORT_FAILED") this.#connection = this.connectionLoss(exitCode);
      this.stdout.end();
      this.stderr.end();
      const inputError = this.error(code ?? "INPUT_CLOSED");
      for (const pending of this.#acks.values()) pending.reject(inputError);
      this.#acks.clear();
      for (const wake of this.#windowWaiters.splice(0)) wake();
      if (code) {
        const error = this.error(code);
        this.#rejectReady(error);
        this.#rejectCompletion(error);
      } else if (this.#exitCode !== undefined) {
        this.#resolveCompletion({ exitCode: this.#exitCode });
      }
    });
    for (const stream of [this.stdout, this.stderr]) {
      const resume = (): void => {
        this.#blocked.delete(stream);
        this.parse();
        if (this.#blocked.size === 0) child.stdout.resume();
      };
      stream.on("drain", resume);
      stream.on("close", resume);
    }
    if (signal?.aborted) abort();
  }

  get pid(): number {
    return this.#pid;
  }
  get identity(): string | undefined {
    return this.#identity;
  }
  /** True when OpenSSH itself failed before the worker started, not a cancel or a timeout. */
  get transportLost(): boolean {
    return (
      this.#closed &&
      !this.#handshake &&
      this.#failure === undefined &&
      this.#transportCode === "TRANSPORT_FAILED"
    );
  }
  /** True when the network broke the connection before the target sent anything: the worker
   * reports itself before it runs the request, so nothing ran, and another attempt may succeed. */
  get reconnectable(): boolean {
    return (
      this.#closed &&
      this.#connection?.phase === "connecting" &&
      sshConnectionLossTransient(this.#connection.reason)
    );
  }
  /** True when the remote shell could not start this interpreter; nothing ran on the target. */
  get interpreterMissing(): boolean {
    return this.#closed && !this.#handshake && this.#transportCode === "DEPENDENCY_UNAVAILABLE";
  }
  async sendInitial(bootstrap: Buffer, request: string): Promise<void> {
    this.#requested = true;
    await this.sendBytes(bootstrap);
    await this.sendLine(request);
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.#closed || this.#ending || this.#stopping) throw this.error("INPUT_CLOSED");
    if (this.#queuedBytes + bytes.length > INPUT_QUEUE_BYTES) throw this.error("INPUT_LIMIT");
    const data = Buffer.from(bytes);
    this.#queuedBytes += data.length;
    // Frames leave in call order once earlier writes have sent theirs. Acknowledgements of
    // consecutive writes overlap, so a caller that keeps two writes pending never idles the link.
    const sent = this.#queue.then(async () => {
      const accepted: Promise<void>[] = [];
      for (let offset = 0; offset < data.length; offset += INPUT_FRAME_BYTES) {
        await this.openInputWindow();
        if (this.#stopping || this.#closed) {
          const closed = Promise.reject(this.error("INPUT_CLOSED"));
          void closed.catch(() => {});
          accepted.push(closed);
          break;
        }
        this.#unacknowledgedFrames++;
        const frame = this.sendAcknowledged({
          kind: "input",
          bytes: data.subarray(offset, offset + INPUT_FRAME_BYTES).toString("base64"),
        }).finally(() => {
          this.#unacknowledgedFrames--;
          this.#windowWaiters.shift()?.();
        });
        void frame.catch(() => {});
        accepted.push(frame);
      }
      return accepted;
    });
    this.#queue = sent.then(() => {});
    const settled = sent.then((accepted) => Promise.allSettled(accepted));
    this.#drained = Promise.all([this.#drained, settled]).then(() => {});
    try {
      await Promise.all(await sent);
    } finally {
      // Bytes stay counted until their frames settle, which bounds the memory held for them.
      await settled;
      this.#queuedBytes -= data.length;
    }
  }

  async end(): Promise<void> {
    if (this.pty) throw new SshBackendError("PTY_INPUT_NOT_CLOSABLE", this.source, "not-applied");
    this.#ending = true;
    // The worker accepts the end of input only after it has written every pending frame.
    await this.#drained;
    await this.send({ kind: "end" });
  }

  async resize(cols: number, rows: number): Promise<void> {
    if (!this.pty) throw new SshBackendError("PTY_REQUIRED", this.source, "not-applied");
    validateDimensions(cols, rows);
    await this.sendAcknowledged({ kind: "resize", cols, rows });
  }
  stop(): Promise<{ readonly exitCode: number }> {
    if (!this.#closed && !this.#stopping) {
      this.#stopping = true;
      void this.send({ kind: "stop" }).catch(() => {});
      // A disconnected transport or undrained output must not keep the local SSH child alive.
      this.#stopTimer = setTimeout(() => {
        if (this.#failure === undefined) {
          this.#failure = "TRANSPORT_FAILED";
          this.#stopUnconfirmed = true;
        }
        this.child.kill("SIGKILL");
      }, 5000);
      this.child.stdout.resume();
      this.stdout.resume();
      this.stderr.resume();
    }
    return this.completion.catch((error: unknown) => {
      // Only a clean SSH close and an actual native exit frame prove cancellation cleanup.
      if (
        this.#failure === "CANCELLED" &&
        this.#transportExit === 0 &&
        this.#exitCode !== undefined
      ) {
        return { exitCode: this.#exitCode };
      }
      throw error;
    });
  }

  cancel(code: string): void {
    if (this.#closed) return;
    this.#failure ??= code;
    void this.stop().catch(() => {});
  }

  private error(code: string): SshBackendError {
    const knownPreflightFailure = [
      "HOST_KEY_FAILED",
      "AUTH_FAILED",
      "DEPENDENCY_UNAVAILABLE",
      "TARGET_OS_MISMATCH",
    ].includes(code);
    // Before the handshake no worker code has run on the target.
    const effect =
      this.#failureEffect ??
      (!this.#requested || !this.#handshake || knownPreflightFailure ? "not-applied" : "unknown");
    return new SshBackendError(
      code,
      this.source,
      effect,
      code === "TRANSPORT_FAILED" && this.#connection
        ? { connection: this.#connection }
        : undefined,
    );
  }

  /** True once OpenSSH authenticated a connection of its own or the target sent anything.
   * A process that goes through a master never authenticates by itself. */
  private connected(): boolean {
    return (
      this.#lastReceivedAt !== undefined ||
      sshAuthenticated(this.#diagnostics) ||
      sshAuthenticated(this.#diagnosticsTail)
    );
  }

  private connectionLoss(exitCode: number | null): SshConnectionLoss {
    const now = performance.now();
    let reason = this.#stopUnconfirmed
      ? "stop-unconfirmed"
      : sshConnectionLossReason(exitCode, this.#diagnosticsTail);
    // A process that goes through a master only sees the master's socket close.
    if (reason === "unexplained") reason = sshMasterConnectionLossReason(this.masterDiagnostics());
    return {
      reason,
      phase: this.#started ? "running" : this.connected() ? "starting" : "connecting",
      afterMs: Math.round(now - this.#attemptStartedAt),
      ...(this.#lastReceivedAt === undefined
        ? {}
        : { silentMs: Math.round(now - this.#lastReceivedAt) }),
    };
  }

  /** Wait until the worker can take one more input frame without exceeding its INPUT_WINDOW. */
  private async openInputWindow(): Promise<void> {
    while (this.#unacknowledgedFrames >= INPUT_WINDOW_FRAMES && !this.#closed)
      await new Promise<void>((resolve) => this.#windowWaiters.push(resolve));
  }
  private async sendAcknowledged(event: Readonly<Record<string, unknown>>): Promise<void> {
    const id = ++this.#sequence;
    const accepted = new Promise<void>((resolve, reject) => {
      this.#acks.set(id, { resolve, reject });
    });
    void accepted.catch(() => {});
    try {
      await this.send({ ...event, id });
      await accepted;
    } finally {
      this.#acks.delete(id);
    }
  }
  private async send(event: Readonly<Record<string, unknown>>): Promise<void> {
    await this.sendLine(JSON.stringify(event));
  }
  private sendLine(line: string): Promise<void> {
    return this.sendBytes(Buffer.from(`${line}\n`, "utf8"));
  }
  private sendBytes(bytes: Buffer): Promise<void> {
    if (this.#closed) return Promise.reject(this.error("INPUT_CLOSED"));
    return new Promise((resolve, reject) => {
      this.child.stdin.write(bytes, (error) => {
        if (error) reject(this.error("INPUT_CLOSED"));
        else resolve();
      });
    });
  }

  /** Skip shell startup output, then accept the loader's platform report. */
  private handshake(): boolean {
    const marker = this.#buffer.indexOf(handshakeMarker);
    const end = marker < 0 ? -1 : this.#buffer.indexOf(10, marker);
    if (end < 0) {
      if (this.#buffer.length > 65536) this.cancel("INVALID_RESPONSE");
      return false;
    }
    let report: unknown;
    try {
      report = JSON.parse(
        this.#buffer.subarray(marker + handshakeMarker.length, end).toString("utf8"),
      );
    } catch {
      this.cancel("INVALID_RESPONSE");
      return false;
    }
    this.#buffer = this.#buffer.subarray(end + 1);
    if (!Value.Check(handshakeSchema, report)) {
      this.cancel("INVALID_RESPONSE");
      return false;
    }
    if (!report.accepted) {
      this.cancel("TARGET_OS_MISMATCH");
      return false;
    }
    this.#handshake = true;
    return true;
  }

  private parse(): void {
    if (!this.#handshake && !this.handshake()) return;
    while (this.#blocked.size === 0) {
      const end = this.#buffer.indexOf(10);
      if (end < 0) {
        if (this.#buffer.length > 65536) this.cancel("FRAME_LIMIT");
        return;
      }
      if (end > 65536) {
        this.cancel("FRAME_LIMIT");
        return;
      }
      const line = this.#buffer.subarray(0, end);
      this.#buffer = this.#buffer.subarray(end + 1);
      let frame: unknown;
      try {
        frame = JSON.parse(line.toString("utf8"));
      } catch {
        this.cancel("INVALID_RESPONSE");
        return;
      }
      if (!Value.Check(frameSchema, frame)) {
        this.cancel("INVALID_RESPONSE");
        return;
      }
      this.receive(frame);
    }
    this.child.stdout.pause();
  }

  private receive(frame: Frame): void {
    if (frame.kind === "ready") {
      if (this.#started) {
        this.cancel("INVALID_RESPONSE");
        return;
      }
      this.#started = true;
      this.#pid = frame.pid;
      this.#identity = frame.identity;
      this.#resolveReady();
    } else if (frame.kind === "ack") {
      const pending = this.#acks.get(frame.id);
      if (!pending) {
        this.cancel("INVALID_RESPONSE");
        return;
      }
      this.#acks.delete(frame.id);
      pending.resolve();
    } else if (frame.kind === "exit") {
      this.#exitCode = frame.exitCode;
    } else if (frame.kind === "error") {
      this.#failure = frame.code;
      this.#failureEffect = frame.effect;
    } else {
      const bytes = Buffer.from(frame.bytes, "base64");
      if (bytes.toString("base64") !== frame.bytes) {
        this.cancel("INVALID_RESPONSE");
        return;
      }
      const stream = frame.kind === "stdout" ? this.stdout : this.stderr;
      // A closed consumer cannot drain. Discard its output, but still require the exit frame.
      if (!stream.destroyed && !stream.write(bytes)) this.#blocked.add(stream);
    }
  }
}
