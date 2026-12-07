import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BRIDGE_VERSION,
  type BridgeItem,
} from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";
import { TerminalBridge } from "#src/plugins/pi-agent-ide-terminal/src/bridge/terminal-bridge.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";

/** Any record on the wire, read loosely so a test checks the JSON, not the plugin's types. */
export interface Wire {
  readonly v?: number;
  readonly type?: string;
  readonly token?: string;
  readonly bridgeId?: string;
  readonly pid?: number;
  readonly generation?: string;
  readonly seq?: number;
  readonly owner?: string | null;
  readonly items?: readonly BridgeItem[];
  readonly item?: BridgeItem;
  readonly id?: string;
  readonly from?: number;
  readonly to?: number;
  readonly text?: string;
  readonly gap?: boolean;
  readonly requestId?: string;
  readonly ok?: boolean;
  readonly result?: {
    readonly text?: string;
    readonly from?: number;
    readonly to?: number;
    readonly nextBefore?: string;
    readonly size?: number;
    readonly ended?: boolean;
    readonly at?: number;
    readonly cursor?: string;
    readonly status?: string;
  };
  readonly error?: { readonly code?: string; readonly message?: string };
  /** Which connection of this harness delivered the record, from 1. Not part of the wire. */
  readonly connection?: number;
  /** Size of the record's line on the wire, in bytes. Not part of the wire. */
  readonly bytes?: number;
  /** When the harness read the record. Not part of the wire. */
  readonly receivedAt?: number;
}

export function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface HarnessOptions {
  /** Share a session manager with the caller; the harness then does not dispose it. */
  readonly manager?: TerminalSessionManager;
  /** Do not start the broker's listener yet; call `listen()` later. */
  readonly deferListen?: boolean;
  readonly owner?: () => string | undefined;
}

/**
 * A real terminal bridge on a real Unix socket with the test acting as the broker. Nothing in it
 * is mocked: the bridge talks to a real session manager and the records are read from the wire.
 */
export class BridgeHarness {
  readonly records: Wire[] = [];
  readonly manager: TerminalSessionManager;
  bridge!: TerminalBridge;
  /** The latest connection. */
  broker: Socket | undefined;
  connections = 0;
  #server: Server;
  #sockets: Socket[] = [];
  #directory = "";
  #socketPath = "";
  #counter = 0;
  readonly #waiters = new Set<() => void>();
  readonly #ownsManager: boolean;

  private constructor(options: HarnessOptions) {
    this.#ownsManager = options.manager === undefined;
    this.manager = options.manager ?? new TerminalSessionManager();
    this.#server = createServer((socket) => this.#accept(socket));
  }

  static async start(options: HarnessOptions = {}): Promise<BridgeHarness> {
    const harness = new BridgeHarness(options);
    harness.#directory = await mkdtemp(join(tmpdir(), "bridge-harness-"));
    harness.#socketPath = join(harness.#directory, "t");
    if (options.deferListen !== true) await harness.listen();
    harness.bridge = new TerminalBridge(
      harness.manager,
      { socketPath: harness.#socketPath, token: "tok", bridgeId: "bridge-1" },
      options.owner ?? (() => "owner-1"),
    );
    return harness;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.#server.listen(this.#socketPath, resolve));
  }

  #accept(socket: Socket): void {
    this.connections += 1;
    const connection = this.connections;
    this.broker = socket;
    this.#sockets.push(socket);
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("data", (text: string) => {
      pending += text;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const line = pending.slice(0, end);
        this.records.push({
          ...(JSON.parse(line) as Wire),
          connection,
          receivedAt: Date.now(),
          bytes: Buffer.byteLength(line) + 1,
        });
        pending = pending.slice(end + 1);
      }
      const waiters = [...this.#waiters];
      this.#waiters.clear();
      for (const wake of waiters) wake();
    });
    socket.on("error", () => {});
  }

  async close(): Promise<void> {
    this.bridge.dispose();
    for (const socket of this.#sockets) socket.destroy();
    if (this.#ownsManager) await this.manager.dispose();
    this.#server.close();
    await rm(this.#directory, { recursive: true, force: true });
  }

  /** Cut the broker's side of the connection, as a broker restart or a crash does. */
  drop(): void {
    this.broker?.destroy();
  }

  /** Stop reading from the broker's socket, as a hub that is stuck does. */
  stallReading(): void {
    this.broker?.pause();
  }

  resumeReading(): void {
    this.broker?.resume();
  }

  /** Default wait of `until`, `ask` and friends; raise it for slow targets. */
  timeoutMs = 8000;

  async until(
    predicate: () => boolean,
    label: string,
    timeoutMs: number = this.timeoutMs,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) {
        const seen = this.records
          .slice(-20)
          .map((record) => record.type ?? record.requestId)
          .join(",");
        throw new Error(`Timed out waiting for ${label}; last records ${seen}`);
      }
      await sleep(20);
    }
  }

  async untilAsync(
    predicate: () => Promise<boolean>,
    label: string,
    timeoutMs: number = this.timeoutMs,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
      await sleep(50);
    }
  }

  /** Send a request without waiting; returns its id. */
  send(op: string, fields: Record<string, unknown>): string {
    this.#counter += 1;
    const requestId = `r${this.#counter}`;
    this.broker?.write(`${JSON.stringify({ v: BRIDGE_VERSION, requestId, op, ...fields })}\n`);
    return requestId;
  }

  async response(requestId: string, timeoutMs: number = this.timeoutMs): Promise<Wire> {
    const find = () => this.records.findLast((r) => r.requestId === requestId);
    const deadline = Date.now() + timeoutMs;
    for (let found = find(); found === undefined; found = find()) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for the response to ${requestId}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(left, 100));
        this.#waiters.add(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return must(find(), "response");
  }

  /** Send a request to the plugin and wait for its response. */
  async ask(
    op: string,
    fields: Record<string, unknown>,
    timeoutMs: number = this.timeoutMs,
  ): Promise<Wire> {
    return await this.response(this.send(op, fields), timeoutMs);
  }

  pushes(type: string): Wire[] {
    return this.records.filter((r) => r.type === type);
  }

  changedItems(): BridgeItem[] {
    return this.pushes("changed").map((r) => must(r.item, "item"));
  }

  hasItem(id: string, accept: (item: BridgeItem) => boolean = () => true): boolean {
    return this.changedItems().some((item) => item.id === id && accept(item));
  }

  /** The latest item the bridge announced for a terminal. */
  lastItem(id: string): BridgeItem {
    const item = this.lastItemOrUndefined(id);
    if (item === undefined) throw new Error(`No changed item for ${id}`);
    return item;
  }

  lastItemOrUndefined(id: string): BridgeItem | undefined {
    const items = this.changedItems();
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index];
      if (item?.id === id) return item;
    }
    return undefined;
  }

  firstSnapshot(): Wire {
    return must(this.pushes("snapshot")[0], "snapshot");
  }

  /** Wait until the bridge has connected `connection` times and sent a snapshot on the last. */
  async reconnected(connection: number, timeoutMs = 12_000): Promise<Wire> {
    await this.until(
      () => this.pushes("snapshot").some((r) => r.connection === connection),
      `the snapshot on connection ${connection}`,
      timeoutMs,
    );
    return must(
      this.pushes("snapshot").find((r) => r.connection === connection),
      "snapshot",
    );
  }

  /** Wait for the first snapshot of the current connection. */
  async ready(): Promise<void> {
    await this.until(() => this.pushes("snapshot").length >= 1, "the first snapshot");
  }

  /** Every `output` record of one terminal, in arrival order. */
  outputs(id: string, connection?: number): Wire[] {
    return this.pushes("output").filter(
      (r) => r.id === id && (connection === undefined || r.connection === connection),
    );
  }

  /** Read every page of a terminal's log back to its start through `before` cursors. */
  async readAll(id: string, limit: number): Promise<{ text: string; pages: Wire[] }> {
    const pages: Wire[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.ask("read", {
        id,
        limit,
        ...(before === undefined ? {} : { before }),
      });
      if (page.ok !== true) throw new Error(`read failed: ${page.error?.code}`);
      pages.push(page);
      const next = page.result?.nextBefore;
      if (next === undefined) break;
      if (next === before) throw new Error(`paging makes no progress at ${next}`);
      before = next;
    }
    return {
      text: pages
        .map((p) => p.result?.text ?? "")
        .reverse()
        .join(""),
      pages,
    };
  }
}
