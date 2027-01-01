import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable, Writable } from "node:stream";

const HEADER_SIZE = 9;
const MAX_FRAME_SIZE = 16 * 1024 * 1024;
const DATA = 0;
const CREDIT = 1;
const CLOSE = 2;

type StreamHandler = (kind: number, payload: Buffer) => void | Promise<void>;
type PendingCall = { resolve: (value: unknown) => void; reject: (error: Error) => void };

/** A Core RPC rejection, retaining the machine-readable kind for safe fallback decisions. */
export class CoreRpcError extends Error {
  constructor(
    message: string,
    readonly kind: string | undefined,
  ) {
    super(`Core RPC failed: ${message}`);
  }
}

/** The connection itself ended, as at a restart of Core. A fault in its data is another error. */
export class CoreConnectionLost extends Error {}

/** A framed Core connection. Credit is returned only after a stream handler consumes DATA. */
export class HerdrFramedClient {
  readonly #input: Readable;
  readonly #output: Writable;
  readonly #child?: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, PendingCall>();
  readonly #handlers = new Map<number, StreamHandler>();
  readonly #busy = new Set<number>();
  readonly #retired = new Set<number>();
  readonly #queued = new Map<number, Array<{ kind: number; payload: Buffer }>>();
  readonly #disconnectListeners = new Set<(error: Error) => void>();
  readonly #notificationListeners = new Set<(method: string, params: unknown) => void>();
  #buffer: Buffer = Buffer.alloc(0);
  #nextId = 1;
  #mode: "plain" | "framed" | "closed" = "plain";
  #opening = false;
  #failure?: Error;

  constructor(input: Readable, output: Writable, child?: ChildProcessWithoutNullStreams) {
    this.#input = input;
    this.#output = output;
    this.#child = child;
    input.on("data", this.#onData);
    input.on("end", this.#onEnd);
    input.on("error", this.#onError);
    output.on("error", this.#onError);
    child?.on("error", this.#onError);
  }

  /** Use Core's own endpoint discovery, including Windows pipe and custom socket settings. */
  static connect(executable = "circus"): HerdrFramedClient {
    const child = spawn(executable, ["connect"], { stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.resume();
    return new HerdrFramedClient(child.stdout, child.stdin, child);
  }

  /** Negotiate framed mode. The reply is still plain JSON, subsequent bytes are frames. */
  async open(): Promise<unknown> {
    if (this.#opening || this.#mode !== "plain") throw new Error("Core connection is already open");
    this.#opening = true;
    const id = this.#nextId++;
    const result = new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.#output.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method: "hello", params: { framed: true } })}\n`,
    );
    return await result;
  }

  /** Send a JSON-RPC call; responses may arrive in any order. */
  call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.#mode !== "framed") return Promise.reject(new Error("Core connection is not open"));
    const id = this.#nextId++;
    const result = new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.send(0, DATA, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params })));
    return result;
  }

  /** Register once after the response returns a channel. Frames received earlier are retained. */
  onStream(channel: number, handler: StreamHandler): () => void {
    if (this.#mode === "closed") throw this.#failure ?? new Error("Core connection closed");
    if (channel === 0 || this.#handlers.has(channel) || this.#retired.has(channel))
      throw new Error("Invalid or already registered Core stream");
    this.#handlers.set(channel, handler);
    try {
      this.#drain(channel);
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    return () => {
      this.#handlers.delete(channel);
      this.#retired.add(channel);
    };
  }

  /** Subscribe to JSON-RPC notifications delivered on channel zero. */
  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.#notificationListeners.add(listener);
    return () => this.#notificationListeners.delete(listener);
  }
  onDisconnect(listener: (error: Error) => void): () => void {
    if (this.#failure !== undefined) {
      listener(this.#failure);
      return () => {};
    }
    this.#disconnectListeners.add(listener);
    return () => this.#disconnectListeners.delete(listener);
  }

  /** Send DATA, CLOSE or a control frame. Callers must respect peer input credit. */
  send(channel: number, kind: number, payload: Buffer = Buffer.alloc(0)): void {
    if (this.#mode !== "framed") throw new Error("Core connection is not open");
    if (payload.length > MAX_FRAME_SIZE) throw new Error("Core frame is too large");
    const header = Buffer.alloc(HEADER_SIZE);
    header.writeUInt32LE(channel, 0);
    header.writeUInt8(kind, 4);
    header.writeUInt32LE(payload.length, 5);
    this.#output.write(Buffer.concat([header, payload]));
  }

  close(): void {
    this.#fail(new Error("Core connection closed"));
    this.#output.end();
    this.#child?.kill();
  }

  readonly #onData = (chunk: Buffer | string): void => {
    try {
      this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
      if (this.#mode === "plain") {
        const newline = this.#buffer.indexOf(10);
        if (newline < 0) return;
        const message = this.#buffer.subarray(0, newline);
        this.#buffer = this.#buffer.subarray(newline + 1);
        this.#handleRpc(message, true);
      }
      while (this.#mode === "framed" && this.#buffer.length >= HEADER_SIZE) {
        const channel = this.#buffer.readUInt32LE(0);
        const kind = this.#buffer.readUInt8(4);
        const length = this.#buffer.readUInt32LE(5);
        if (length > MAX_FRAME_SIZE) throw new Error("Core sent an oversized frame");
        if (this.#buffer.length < HEADER_SIZE + length) return;
        const payload = this.#buffer.subarray(HEADER_SIZE, HEADER_SIZE + length);
        this.#buffer = this.#buffer.subarray(HEADER_SIZE + length);
        if (channel === 0 && kind === DATA) this.#handleRpc(payload, false);
        else if (channel !== 0 && !this.#retired.has(channel)) {
          const queue = this.#queued.get(channel) ?? [];
          queue.push({ kind, payload: Buffer.from(payload) });
          this.#queued.set(channel, queue);
          this.#drain(channel);
        }
      }
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      this.#child?.kill();
    }
  };

  #handleRpc(payload: Buffer, hello: boolean): void {
    const message = JSON.parse(payload.toString("utf8")) as {
      id?: number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { message?: string; data?: { kind?: string } };
    };
    if (message.id === undefined) {
      if (message.method !== undefined)
        for (const listener of this.#notificationListeners)
          listener(message.method, message.params);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.error !== undefined) {
      const error = new CoreRpcError(
        message.error.message ?? "unknown error",
        message.error.data?.kind,
      );
      pending.reject(error);
      if (hello) this.#fail(error);
      return;
    }
    if (hello) this.#mode = "framed";
    pending.resolve(message.result);
  }

  #drain(channel: number): void {
    if (this.#busy.has(channel)) return;
    const handler = this.#handlers.get(channel);
    const queue = this.#queued.get(channel);
    if (!handler || !queue) return;
    while (queue.length > 0 && this.#mode === "framed" && this.#handlers.has(channel)) {
      const item = queue.shift();
      if (!item) break;
      const result = handler(item.kind, item.payload);
      if (result instanceof Promise) {
        this.#busy.add(channel);
        void result
          .then(() => {
            this.#busy.delete(channel);
            if (this.#mode !== "framed" || !this.#handlers.has(channel)) return;
            this.#acknowledge(channel, item.kind, item.payload);
            this.#drain(channel);
          })
          .catch((error: unknown) =>
            this.#fail(error instanceof Error ? error : new Error(String(error))),
          );
        return;
      }
      this.#acknowledge(channel, item.kind, item.payload);
    }
    if (queue.length === 0) this.#queued.delete(channel);
  }

  #acknowledge(channel: number, kind: number, payload: Buffer): void {
    if (kind === DATA && payload.length > 0) {
      const credit = Buffer.alloc(4);
      credit.writeUInt32LE(payload.length);
      this.send(channel, CREDIT, credit);
    }
    if (kind === CLOSE) {
      this.#handlers.delete(channel);
      this.#retired.add(channel);
      this.#queued.delete(channel);
    }
  }

  readonly #onEnd = (): void => this.#fail(new CoreConnectionLost("Core connection ended"));
  readonly #onError = (error: Error): void =>
    this.#fail(new CoreConnectionLost(error.message, { cause: error }));

  #fail(error: Error): void {
    if (this.#mode === "closed") return;
    this.#mode = "closed";
    this.#failure = error;
    this.#input.destroy();
    this.#output.destroy();
    this.#child?.kill();
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    this.#queued.clear();
    this.#handlers.clear();
    for (const listener of this.#disconnectListeners) listener(error);
    this.#disconnectListeners.clear();
    this.#input.off("data", this.#onData);
    this.#input.off("end", this.#onEnd);
  }
}
