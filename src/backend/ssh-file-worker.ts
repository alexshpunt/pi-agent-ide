import { createInterface } from "node:readline";

import { SshBackendError, type BackendOperationContext, type SshTarget } from "./ssh.ts";
import { startSshProcess, type SshProcessChannel } from "./ssh-channel.ts";
import { neutralDirectory, remotePython, sshWorkerBundle, targetOs } from "./ssh-transport.ts";

const MAX_REPLY_BYTES = 48 * 1024 * 1024;
const WRITE_CHUNK_BYTES = 64 * 1024;
const IDLE_MS = 10_000;

// Other operations marked non-mutating may still create private state or run arbitrary Git argv.
const RETRYABLE_READS = new Set([
  "stat",
  "lstat",
  "temporary-environment",
  "object-snapshot",
  "read",
  "read-range",
  "list",
  "realpath",
  "formatter-config-paths",
  "formatter-executables",
  "formatter-evidence",
]);

/** A target-owned sequential worker, shared only by its explicit owner. */
export class SshFileWorkerPool {
  #worker?: FileWorker;
  #controller?: AbortController;
  #queue: Promise<void> = Promise.resolve();
  #pending = 0;
  #holds = 0;
  #idle?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly target: SshTarget,
    private readonly direct = false,
  ) {}

  /** Keep an idle worker available until released, aborted, or the retention timeout expires. */
  retain(timeoutMs: number, signal?: AbortSignal): () => void {
    clearTimeout(this.#idle);
    this.#holds++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", release);
      this.#holds--;
      this.scheduleIdle();
    };
    const timer = setTimeout(release, timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", release, { once: true });
    if (signal?.aborted) release();
    return release;
  }

  private scheduleIdle(): void {
    if (this.#pending !== 0 || this.#holds !== 0 || !this.#worker) return;
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => void this.closeWorker(), IDLE_MS);
    this.#idle.unref();
  }

  request(
    input: Readonly<Record<string, unknown>>,
    source: string,
    mutation: boolean,
    context: BackendOperationContext,
    timeoutMs: number,
    validate: (reply: string) => void,
  ): Promise<string> {
    clearTimeout(this.#idle);
    this.#pending++;
    const deadline = performance.now() + timeoutMs;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const signal = context.signal
      ? AbortSignal.any([context.signal, timeout.signal])
      : timeout.signal;
    let active = false;
    let sent = false;
    let rejectWaiting: (error: SshBackendError) => void = () => {};
    const cancelled = () =>
      new SshBackendError(
        timeout.signal.aborted ? "TIMEOUT" : "CANCELLED",
        source,
        active && sent && mutation ? "unknown" : "not-applied",
      );
    const waiting = new Promise<never>((_, reject) => {
      rejectWaiting = reject;
    });
    const abort = () => {
      if (active) this.#controller?.abort();
      else rejectWaiting(cancelled());
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();

    const job = this.#queue.then(async () => {
      signal.throwIfAborted();
      active = true;
      try {
        for (let attempt = 0; ; attempt++) {
          const reused = this.#worker !== undefined;
          try {
            if (!this.#worker) {
              const controller = new AbortController();
              this.#controller = controller;
              this.#worker = await FileWorker.start(
                this.target,
                source,
                controller.signal,
                Math.max(1, deadline - performance.now()),
                this.direct,
              );
            }
            if (signal.aborted) throw cancelled();
            sent = true;
            const reply = await this.#worker.request(input, source, mutation);
            // Cancellation also stops the channel; a final reply does not make it reusable.
            signal.throwIfAborted();
            validate(reply);
            return reply;
          } catch (error) {
            await this.closeWorker();
            if (signal.aborted) throw cancelled();
            // Only reads on a reused channel may be replayed after transport failure.
            if (
              attempt === 0 &&
              reused &&
              !mutation &&
              typeof input.operation === "string" &&
              RETRYABLE_READS.has(input.operation) &&
              error instanceof SshBackendError &&
              (error.code === "TRANSPORT_FAILED" || error.code === "INPUT_CLOSED")
            )
              continue;
            throw error;
          }
        }
      } finally {
        active = false;
      }
    });
    this.#queue = job
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.#pending--;
        this.scheduleIdle();
      });
    return Promise.race([job, waiting]).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    });
  }

  private async closeWorker(): Promise<void> {
    const worker = this.#worker;
    this.#worker = undefined;
    this.#controller = undefined;
    await worker?.close();
  }
}

class FileWorker {
  static async start(
    target: SshTarget,
    source: string,
    signal: AbortSignal,
    timeoutMs: number,
    direct: boolean,
  ) {
    const channel = await startSshProcess(
      target,
      remotePython(await sshWorkerBundle(targetOs(target), "file")),
      ["file-session"],
      neutralDirectory(target),
      { signal, timeoutMs, gracefulStop: true, direct },
    ).catch((error: unknown) => {
      if (!(error instanceof SshBackendError)) throw error;
      throw new SshBackendError(error.code, source, "not-applied", {
        cause: error,
        connection: error.connection,
      });
    });
    return new FileWorker(channel);
  }

  readonly #lines;
  readonly #replies;

  private constructor(private readonly channel: SshProcessChannel) {
    this.#lines = createInterface({ input: channel.stdout, crlfDelay: Infinity });
    this.#replies = this.#lines[Symbol.asyncIterator]();
    channel.stderr.resume();
  }

  async request(
    input: Readonly<Record<string, unknown>>,
    source: string,
    mutation: boolean,
  ): Promise<string> {
    const effect = mutation ? "unknown" : "not-applied";
    let bytes = 0;
    const boundReply = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_REPLY_BYTES) void this.channel.stop().catch(() => undefined);
    };
    this.channel.stdout.on("data", boundReply);
    try {
      const request = Buffer.from(`${JSON.stringify(input)}\n`);
      for (let offset = 0; offset < request.length; offset += WRITE_CHUNK_BYTES)
        await this.channel.write(request.subarray(offset, offset + WRITE_CHUNK_BYTES));
      const reply = await this.#replies.next();
      if (bytes > MAX_REPLY_BYTES) throw new SshBackendError("CONTENT_LIMIT", source, effect);
      if (reply.done) {
        await this.channel.completion;
        throw new SshBackendError("INVALID_RESPONSE", source, effect);
      }
      return reply.value;
    } catch (error) {
      if (bytes > MAX_REPLY_BYTES) throw new SshBackendError("CONTENT_LIMIT", source, effect);
      if (!(error instanceof SshBackendError)) throw error;
      throw new SshBackendError(error.code, source, effect, {
        cause: error,
        connection: error.connection,
      });
    } finally {
      this.channel.stdout.off("data", boundReply);
    }
  }

  async close(): Promise<void> {
    this.#lines.close();
    await this.channel.stop().catch(() => undefined);
  }
}
