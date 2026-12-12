import { createConnection, type Socket } from "node:net";

function hasTerminal(items: unknown[], terminal: string): boolean {
  return items.some(
    (item) =>
      item !== null && typeof item === "object" && "address" in item && item.address === terminal,
  );
}

/** A best-effort wakeup, never a source of agent state. */
export class CoreEvents {
  private socket?: Socket;
  private retry?: ReturnType<typeof setTimeout>;
  private buffer = "";
  private ready = false;
  private closed = false;
  private listeners = new Set<() => void>();
  private revision = 0;
  private sequence = -1;

  constructor(
    private endpoint: string,
    private terminal: string,
  ) {
    this.connect();
  }

  get visible(): boolean {
    return this.ready;
  }

  get version(): number {
    return this.revision;
  }

  wake(): void {
    this.revision++;
    for (const listener of this.listeners) listener();
  }

  async wait(version: number, ms: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (version !== this.revision) return;
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        clearTimeout(timer);
        this.listeners.delete(changed);
        signal.removeEventListener("abort", aborted);
        if (error !== undefined) reject(error);
        else resolve();
      };
      const changed = () => finish();
      const aborted = () => finish(signal.reason);
      const timer = setTimeout(changed, ms);
      this.listeners.add(changed);
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
      else if (version !== this.revision) changed();
    });
  }

  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.socket?.destroy();
    this.wake();
  }

  private connect(): void {
    if (this.closed) return;
    this.buffer = "";
    this.sequence = -1;
    const socket = createConnection(this.endpoint);
    this.socket = socket;
    socket.setEncoding("utf8");
    // Core sends a heartbeat every 15 seconds. A stalled connection is not a healthy stream.
    socket.setTimeout(35_000, () => socket.destroy());
    socket.on("connect", () => {
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "events.subscribe",
          params: { terminal: this.terminal },
        }) + "\n",
      );
    });
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      // A malformed or unbounded response cannot leave an apparently healthy subscription.
      if (this.buffer.length > 8 * 1024 * 1024) return socket.destroy();
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        try {
          const message = JSON.parse(line) as {
            id?: number;
            result?: { seq?: number; terminals?: { address?: string }[] };
            method?: string;
            params?: {
              seq?: number;
              terminals?: { address?: string }[];
              type?: string;
              terminal?: string;
            };
          };
          if (message.id === 1) {
            const result = message.result;
            if (
              !result ||
              typeof result.seq !== "number" ||
              !Number.isSafeInteger(result.seq) ||
              !Array.isArray(result.terminals)
            )
              return socket.destroy();
            this.sequence = result.seq;
            this.ready = hasTerminal(result.terminals, this.terminal);
            this.wake();
          } else if (message.method === "missed") {
            const params = message.params;
            if (
              this.sequence < 0 ||
              !params ||
              typeof params.seq !== "number" ||
              !Number.isSafeInteger(params.seq) ||
              !Array.isArray(params.terminals)
            )
              return socket.destroy();
            if (params.seq < this.sequence) continue;
            this.sequence = params.seq;
            this.ready = hasTerminal(params.terminals, this.terminal);
            this.wake();
          } else if (message.method === "event") {
            const params = message.params;
            if (
              this.sequence < 0 ||
              !params ||
              typeof params.seq !== "number" ||
              !Number.isSafeInteger(params.seq) ||
              typeof params.type !== "string"
            )
              return socket.destroy();
            if (params.seq <= this.sequence) continue;
            this.sequence = params.seq;
            if (params.terminal !== this.terminal) continue;
            if (params.type === "removed") this.ready = false;
            if (params.type === "created") this.ready = true;
            if (params.type !== "foreground" && params.type !== "size") this.wake();
          }
        } catch {
          return socket.destroy();
        }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.ready = false;
      this.wake();
      if (!this.closed) this.retry = setTimeout(() => this.connect(), 2000);
    });
  }
}
