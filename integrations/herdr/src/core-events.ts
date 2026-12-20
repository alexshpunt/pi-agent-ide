import { createConnection, type Socket } from "node:net";

import { debuglog } from "node:util";

const debug = debuglog("herdr");

function validTerminals(value: unknown): value is { address: string }[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item: unknown) =>
        item !== null &&
        typeof item === "object" &&
        "address" in item &&
        typeof item.address === "string" &&
        item.address.length > 0,
    )
  );
}

function readLabels(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.every(([, label]) => typeof label === "string")
    ? (Object.fromEntries(entries) as Record<string, string>)
    : undefined;
}

function hasReportedStatus(items: unknown[], terminal: string): boolean {
  return items.some((item) => {
    if (!item || typeof item !== "object" || !("address" in item) || item.address !== terminal)
      return false;
    return (
      "state" in item && item.state === "live" && "status" in item && reportedStatus(item.status)
    );
  });
}

function reportedStatus(status: unknown): boolean {
  return (
    !!status && typeof status === "object" && "state" in status && typeof status.state === "string"
  );
}

/** A best-effort wakeup, never a source of agent state. */
export class CoreEvents {
  private socket?: Socket;
  private retry?: ReturnType<typeof setTimeout>;
  private buffer = "";
  private ready = false;
  private present = false;
  private closed = false;
  private listeners = new Set<() => void>();
  private revision = 0;
  private sequence = -1;
  private labelsValue: Record<string, string> = {};
  private changeListeners = new Set<() => void>();

  constructor(
    private endpoint: string,
    private terminal: string,
    private allTerminals = false,
  ) {
    this.connect();
  }

  get visible(): boolean {
    return this.ready;
  }
  /** True only while a valid, connected Core snapshot says this terminal is absent. */
  get absent(): boolean {
    return this.sequence >= 0 && !this.present;
  }

  get version(): number {
    return this.revision;
  }

  /** Labels reported for this terminal in the latest snapshot or labels event. */
  get labels(): Readonly<Record<string, string>> {
    return this.labelsValue;
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  wake(): void {
    this.revision++;
    for (const listener of this.listeners) listener();
    for (const listener of this.changeListeners) listener();
  }

  async wait(version: number, ms: number | undefined, signal: AbortSignal): Promise<void> {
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
      const timer = ms === undefined ? undefined : setTimeout(changed, ms);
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

  private snapshot(terminals: unknown[]): void {
    const own = terminals.find(
      (item): item is { address: string; labels?: unknown } =>
        item !== null &&
        typeof item === "object" &&
        "address" in item &&
        item.address === this.terminal,
    );
    this.present = !!own;
    const labels = own && "labels" in own ? readLabels(own.labels) : undefined;
    if (labels) this.labelsValue = labels;
    this.ready = hasReportedStatus(terminals, this.terminal);
    if (this.present && !this.ready)
      debug("%s has no reported program status; polling", this.terminal);
  }

  private connect(): void {
    if (this.closed) return;
    this.buffer = "";
    this.sequence = -1;
    const socket = createConnection(this.endpoint);
    this.socket = socket;
    const invalidate = () => {
      this.sequence = -1;
      this.ready = false;
      this.wake();
      socket.destroy();
    };
    socket.setEncoding("utf8");
    // Core sends a heartbeat every 15 seconds. A stalled connection is not a healthy stream.
    socket.setTimeout(35_000, () => socket.destroy());
    socket.on("connect", () => {
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "events.subscribe",
          params: this.allTerminals ? {} : { terminal: this.terminal },
        }) + "\n",
      );
    });
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      // A malformed or unbounded response cannot leave an apparently healthy subscription.
      if (this.buffer.length > 8 * 1024 * 1024) return invalidate();
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        try {
          const message = JSON.parse(line) as {
            id?: number;
            result?: {
              seq?: number;
              terminals?: { address?: string; labels?: unknown }[];
            };
            method?: string;
            params?: {
              seq?: number;
              terminals?: { address?: string; labels?: unknown }[];
              type?: string;
              terminal?: string;
              data?: { status?: unknown; labels?: unknown };
            };
          };
          if (message.id === 1) {
            const result = message.result;
            if (
              !result ||
              typeof result.seq !== "number" ||
              !Number.isSafeInteger(result.seq) ||
              !validTerminals(result.terminals)
            )
              return invalidate();
            this.sequence = result.seq;
            this.snapshot(result.terminals);
            this.wake();
          } else if (message.method === "missed") {
            const params = message.params;
            if (
              this.sequence < 0 ||
              !params ||
              typeof params.seq !== "number" ||
              !Number.isSafeInteger(params.seq) ||
              !validTerminals(params.terminals)
            )
              return invalidate();
            if (params.seq < this.sequence) continue;
            this.sequence = params.seq;
            this.snapshot(params.terminals);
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
              return invalidate();
            if (params.seq <= this.sequence) continue;
            this.sequence = params.seq;
            if (params.terminal !== this.terminal) continue;
            if (params.type === "removed") {
              this.present = false;
              this.ready = false;
            } else if (params.type === "created") {
              this.present = true;
              this.ready = false;
            } else if (params.type === "status" && this.present) {
              this.ready = reportedStatus(params.data?.status);
              if (!this.ready) debug("%s has no reported program status; polling", this.terminal);
            } else if (params.type === "labels") {
              const labels = readLabels(params.data?.labels);
              if (labels) this.labelsValue = labels;
            } else if (
              params.type === "slept" ||
              params.type === "waking" ||
              params.type === "woke" ||
              params.type === "finished"
            ) {
              this.ready = false;
            }
            if (params.type !== "foreground" && params.type !== "size") this.wake();
          }
        } catch {
          return invalidate();
        }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.ready = false;
      this.sequence = -1;
      this.wake();
      if (!this.closed) this.retry = setTimeout(() => this.connect(), 2000);
    });
  }
}
