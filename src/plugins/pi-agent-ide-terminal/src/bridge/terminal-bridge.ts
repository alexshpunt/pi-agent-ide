import { createConnection, type Socket } from "node:net";
import { open, stat } from "node:fs/promises";
import { statSync } from "node:fs";

import {
  BRIDGE_LIMITS,
  BRIDGE_SOCKET_ENV,
  BRIDGE_TOKEN_ENV,
  BRIDGE_VERSION,
  type BridgeErrorCode,
  type BridgeItem,
  type BridgeKey,
  type BridgePush,
  type BridgeRequest,
  type BridgeResponse,
  type ReadResult,
} from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";
import { displayTail } from "#src/plugins/pi-agent-ide-terminal/src/bridge/display-tail.ts";
import type { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { encodeTerminalKeys } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import type { TerminalSession } from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

export interface BridgeEndpoint {
  readonly socketPath: string;
  readonly token: string;
  /** Identifies this Pi process across extension reloads. */
  readonly bridgeId: string;
}

const endpointKey = Symbol.for("pi-agent-ide.terminal-bridge.endpoint");
type GlobalWithEndpoint = typeof globalThis & { [endpointKey]?: BridgeEndpoint | null };

/**
 * Read the endpoint the broker passed in the environment, once per Pi process, and remove it so
 * the commands this process starts do not inherit it. Later extension loads reuse the first read.
 */
export function takeBridgeEndpoint(
  environment: NodeJS.ProcessEnv = process.env,
): BridgeEndpoint | undefined {
  const shared = globalThis as GlobalWithEndpoint;
  if (shared[endpointKey] !== undefined) return shared[endpointKey] ?? undefined;
  const socketPath = environment[BRIDGE_SOCKET_ENV];
  const token = environment[BRIDGE_TOKEN_ENV];
  delete environment[BRIDGE_SOCKET_ENV];
  delete environment[BRIDGE_TOKEN_ENV];
  if (socketPath === undefined || token === undefined || socketPath === "" || token === "") {
    shared[endpointKey] = null;
    return undefined;
  }
  const endpoint = { socketPath, token, bridgeId: Math.random().toString(16).slice(2, 14) };
  shared[endpointKey] = endpoint;
  return endpoint;
}

class BridgeError extends Error {
  constructor(
    readonly code: BridgeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface Watch {
  sentTo: number;
  busy: boolean;
}

const KEYS: Readonly<Record<BridgeKey, string>> = { interrupt: "Ctrl+C", eof: "Ctrl+D" };

/** Streams terminal state to the broker and serves its read, input and stop requests. */
export class TerminalBridge {
  readonly #manager: TerminalSessionManager;
  readonly #endpoint: BridgeEndpoint;
  readonly #owner: () => string | undefined;
  readonly #stopByUser: (session: TerminalSession) => Promise<void>;
  readonly #removeListener: () => void;
  readonly #sent = new Map<string, string>();
  readonly #dirty = new Set<string>();
  readonly #lastFlush = new Map<string, number>();
  readonly #watches = new Map<string, Watch>();
  #socket: Socket | undefined;
  #connected = false;
  readonly #instance = Math.random().toString(36).slice(2, 8);
  #generation = "";
  #counter = 0;
  #seq = 0;
  #pending = 0;
  #needsSnapshot = false;
  #reconnect: ReturnType<typeof setTimeout> | undefined;
  #delay: number = BRIDGE_LIMITS.reconnectMinMs;
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  /**
   * @param stopByUser Ends a terminal the user stopped in the GUI, keeping its log and exit status.
   *   The plugin passes one that also keeps the agent from being woken for the user's own action;
   *   without it the manager's `stop` is used as is.
   */
  constructor(
    manager: TerminalSessionManager,
    endpoint: BridgeEndpoint,
    owner: () => string | undefined,
    stopByUser: (session: TerminalSession) => Promise<void> = async (session) => {
      await manager.stop(session.source);
    },
  ) {
    this.#manager = manager;
    this.#endpoint = endpoint;
    this.#owner = owner;
    this.#stopByUser = stopByUser;
    const removeChange = manager.onDidChange((session) => this.#touch(session.id));
    const removeComplete = manager.onDidComplete((session) => this.#touch(session.id));
    this.#removeListener = () => {
      removeChange();
      removeComplete();
    };
    this.#connect();
  }

  /** The owning Pi session changed (new session, fork or switch): send a fresh snapshot. */
  ownerChanged(): void {
    if (this.#connected) this.#resnapshot();
  }

  dispose(): void {
    this.#closed = true;
    this.#removeListener();
    clearTimeout(this.#reconnect);
    clearTimeout(this.#flushTimer);
    this.#socket?.destroy();
    this.#watches.clear();
  }

  // Connection ------------------------------------------------------------------------------

  #connect(): void {
    if (this.#closed) return;
    const socket = createConnection(this.#endpoint.socketPath);
    this.#socket = socket;
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      this.#connected = true;
      this.#delay = BRIDGE_LIMITS.reconnectMinMs;
      this.#sent.clear();
      this.#watches.clear();
      this.#generation = this.#nextGeneration();
      this.#seq = 0;
      this.#write({
        v: BRIDGE_VERSION,
        type: "hello",
        token: this.#endpoint.token,
        bridgeId: this.#endpoint.bridgeId,
        pid: process.pid,
      });
      this.#resnapshot();
    });
    socket.on("data", (text: string) => {
      pending += text;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        this.#receive(socket, line);
      }
      if (pending.length > BRIDGE_LIMITS.maxRecord) socket.destroy();
    });
    socket.on("drain", () => {
      if (this.#needsSnapshot) this.#resnapshot();
      else this.#scheduleFlush(0);
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      if (this.#socket === socket) {
        this.#connected = false;
        this.#socket = undefined;
        this.#watches.clear();
      }
      if (this.#closed) return;
      this.#reconnect = setTimeout(() => this.#connect(), this.#delay);
      this.#reconnect.unref();
      this.#delay = Math.min(this.#delay * 2, BRIDGE_LIMITS.reconnectMaxMs);
    });
  }

  /**
   * Write one record. Returns false when the socket is saturated and the record was dropped.
   * A response names the connection its request came from and is dropped when that connection is
   * gone: a request id of a dead connection means nothing to the next one.
   */
  #write(record: BridgePush | BridgeResponse, droppable = false, only?: Socket): boolean {
    const socket = this.#socket;
    if (socket === undefined || !this.#connected || socket.destroyed) return false;
    if (only !== undefined && only !== socket) return false;
    if (droppable && socket.writableLength > BRIDGE_LIMITS.maxQueuedBytes) return false;
    const line = JSON.stringify(record);
    if (line.length > BRIDGE_LIMITS.maxRecord) return false;
    socket.write(`${line}\n`);
    return true;
  }

  // State -----------------------------------------------------------------------------------

  #owned(session: TerminalSession | undefined): session is TerminalSession {
    if (session === undefined) return false;
    const owner = this.#owner();
    return session.origin === undefined || session.origin.sessionId === owner;
  }

  /** Unique per extension instance, so a reload never repeats a generation of the same process. */
  #nextGeneration(): string {
    return `${this.#endpoint.bridgeId}.${this.#instance}.${(this.#counter += 1)}`;
  }

  #resnapshot(): void {
    this.#needsSnapshot = false;
    this.#generation = this.#nextGeneration();
    this.#seq = 0;
    this.#sent.clear();
    const items = this.#manager
      .list()
      .map((snapshot) => this.#manager.getById(snapshot.id))
      .filter((session): session is TerminalSession => this.#owned(session));
    const active = items.filter((s) => s.status === "running" || s.status === "stopping");
    const finished = items.filter((s) => s.status !== "running" && s.status !== "stopping");
    let keep = Math.min(finished.length, 20);
    for (;;) {
      const chosen = [...active, ...finished.slice(0, keep)].map((s) => this.#item(s));
      const record: BridgePush = {
        v: 1,
        type: "snapshot",
        generation: this.#generation,
        seq: this.#seq,
        owner: this.#owner() ?? null,
        items: chosen,
      };
      if (JSON.stringify(record).length <= BRIDGE_LIMITS.maxRecord || keep === 0) {
        if (this.#write(record)) {
          for (const item of chosen) this.#sent.set(item.id, signature(item));
        } else this.#needsSnapshot = true;
        return;
      }
      keep = Math.floor(keep / 2);
    }
  }

  #item(session: TerminalSession): BridgeItem {
    const snapshot = this.#manager.snapshot(session);
    let size = 0;
    try {
      size = statSync(session.fullOutputPath).size;
    } catch {}
    const command = clip(snapshot.command, BRIDGE_LIMITS.maxCommand);
    const cwd = clip(snapshot.cwd, BRIDGE_LIMITS.maxCwd);
    return {
      id: snapshot.id,
      source: snapshot.source,
      ...(snapshot.name === undefined ? {} : { name: snapshot.name }),
      shell: snapshot.shell,
      family: snapshot.shellFamily,
      cwd: cwd.text,
      command: command.text,
      ...(command.clipped || cwd.clipped ? { clipped: true as const } : {}),
      background: snapshot.background,
      status: snapshot.status,
      startedAt: snapshot.startedAt,
      ...(snapshot.endedAt === undefined ? {} : { endedAt: snapshot.endedAt }),
      ...(snapshot.exitCode === undefined ? {} : { exitCode: snapshot.exitCode }),
      ...(snapshot.signal === undefined ? {} : { signal: snapshot.signal }),
      tail: displayTail(snapshot.output, 2, BRIDGE_LIMITS.maxTailLine),
      size,
      ...(snapshot.origin === undefined
        ? {}
        : {
            origin: {
              toolCallId: snapshot.origin.toolCallId,
              parentToolCallId: snapshot.origin.parentToolCallId,
            },
          }),
    };
  }

  #touch(id: string): void {
    if (!this.#connected) return;
    this.#dirty.add(id);
    // A status change goes out at once; output updates are coalesced per terminal.
    const session = this.#manager.getById(id);
    const known = this.#sent.get(id);
    const transition =
      session === undefined || known === undefined || !known.startsWith(`${session.status}|`);
    const last = this.#lastFlush.get(id) ?? 0;
    this.#scheduleFlush(transition ? 0 : Math.max(0, last + BRIDGE_LIMITS.coalesceMs - Date.now()));
  }

  #scheduleFlush(delay: number): void {
    if (this.#flushTimer !== undefined || this.#closed) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      void this.#flush();
    }, delay);
    this.#flushTimer.unref();
  }

  async #flush(): Promise<void> {
    if (!this.#connected || this.#needsSnapshot) return;
    const now = Date.now();
    let later: number | undefined;
    for (const id of [...this.#dirty]) {
      const session = this.#manager.getById(id);
      const known = this.#sent.get(id);
      if (!this.#owned(session)) {
        this.#dirty.delete(id);
        if (known !== undefined) this.#remove(id);
        continue;
      }
      const item = this.#item(session);
      const last = this.#lastFlush.get(id) ?? 0;
      const transition = known === undefined || !known.startsWith(`${item.status}|`);
      if (!transition && now - last < BRIDGE_LIMITS.coalesceMs) {
        later = Math.min(later ?? Infinity, last + BRIDGE_LIMITS.coalesceMs - now);
        continue;
      }
      this.#dirty.delete(id);
      const sig = signature(item);
      if (sig === known) continue;
      const record: BridgePush = {
        v: 1,
        type: "changed",
        generation: this.#generation,
        seq: (this.#seq += 1),
        item,
      };
      if (this.#write(record, true)) {
        this.#sent.set(id, sig);
        this.#lastFlush.set(id, now);
      } else {
        // Intermediate updates are dropped; the next drain sends a snapshot.
        this.#needsSnapshot = true;
        return;
      }
    }
    // Terminals the manager evicted without a change event.
    for (const id of [...this.#sent.keys()]) {
      if (this.#manager.getById(id) === undefined) this.#remove(id);
    }
    if (await this.#pushWatches()) later = Math.min(later ?? Infinity, BRIDGE_LIMITS.coalesceMs);
    if (later !== undefined) this.#scheduleFlush(later);
  }

  #remove(id: string): void {
    this.#sent.delete(id);
    this.#lastFlush.delete(id);
    this.#watches.delete(id);
    this.#write({
      v: 1,
      type: "removed",
      generation: this.#generation,
      seq: (this.#seq += 1),
      id,
    });
  }

  // Output ----------------------------------------------------------------------------------

  /** Push new output to watched terminals. Returns true when more is waiting. */
  async #pushWatches(): Promise<boolean> {
    let more = false;
    for (const [id, watch] of this.#watches) {
      if (watch.busy) continue;
      const session = this.#manager.getById(id);
      if (session === undefined) continue;
      watch.busy = true;
      try {
        const size = (await stat(session.fullOutputPath)).size;
        if (size <= watch.sentTo) continue;
        // Skipping ahead only counts once the skipped range is reported, so a push that is
        // dropped leaves the watcher where it was and the next attempt reports the gap again.
        const gap = size - watch.sentTo > BRIDGE_LIMITS.maxWatchLagBytes;
        const start = gap ? size - BRIDGE_LIMITS.maxPageBytes : watch.sentTo;
        const socket = this.#socket;
        if (socket === undefined || socket.writableLength > BRIDGE_LIMITS.maxQueuedBytes) continue;
        const page = await readRange(
          session.fullOutputPath,
          start,
          Math.min(size, start + BRIDGE_LIMITS.maxPageBytes),
          { startBoundary: gap },
        );
        if (page.to <= start && !gap) continue;
        // The connection can have changed while the log was read; its watches were cleared.
        if (this.#watches.get(id) !== watch) continue;
        const wrote = this.#write(
          {
            v: 1,
            type: "output",
            generation: this.#generation,
            id,
            from: page.from,
            to: page.to,
            text: page.text,
            ...(gap ? { gap: true as const } : {}),
          },
          true,
        );
        if (wrote) {
          watch.sentTo = page.to;
          if (page.to < size) more = true;
        }
      } catch {
        // The log is gone; the item's removal tells the broker.
      } finally {
        watch.busy = false;
      }
    }
    return more;
  }

  // Requests --------------------------------------------------------------------------------

  #receive(socket: Socket, line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      socket.destroy();
      return;
    }
    if (!isRequest(parsed)) {
      socket.destroy();
      return;
    }
    const request = parsed;
    if (this.#pending >= BRIDGE_LIMITS.maxPendingRequests) {
      this.#respond(
        socket,
        request.requestId,
        undefined,
        new BridgeError("busy", "Too many requests"),
      );
      return;
    }
    this.#pending += 1;
    void this.#handle(socket, request)
      .then(
        (result) => this.#respond(socket, request.requestId, result),
        (error: unknown) =>
          this.#respond(
            socket,
            request.requestId,
            undefined,
            error instanceof BridgeError ? error : new BridgeError("failed", "Request failed"),
          ),
      )
      .finally(() => {
        this.#pending -= 1;
      });
  }

  #respond(socket: Socket, requestId: string, result?: unknown, error?: BridgeError): void {
    const response: BridgeResponse =
      error === undefined
        ? { v: 1, requestId, ok: true, result: result ?? null }
        : { v: 1, requestId, ok: false, error: { code: error.code, message: error.message } };
    if (!this.#write(response, false, socket)) {
      this.#write(
        {
          v: 1,
          requestId,
          ok: false,
          error: { code: "too-large", message: "Response is too large" },
        },
        false,
        socket,
      );
    }
  }

  #session(id: unknown): TerminalSession {
    if (typeof id !== "string") throw new BridgeError("bad-request", "Missing terminal id");
    const session = this.#manager.getById(id);
    if (session === undefined) throw new BridgeError("expired", "The terminal is no longer kept");
    if (!this.#owned(session)) throw new BridgeError("not-found", "Unknown terminal");
    return session;
  }

  async #handle(socket: Socket, request: BridgeRequest): Promise<unknown> {
    switch (request.op) {
      case "read": {
        return await this.#read(this.#session(request.id), request.before, request.limit);
      }
      case "watch": {
        const session = this.#session(request.id);
        // A second watcher joins the first one's position, so both see contiguous output.
        const size =
          this.#watches.get(session.id)?.sentTo ??
          (await stat(session.fullOutputPath).catch(() => undefined))?.size;
        if (size === undefined) throw new BridgeError("expired", "The output log is gone");
        // The connection that asked is gone: its watches were cleared and nobody wants this one.
        if (this.#socket !== socket) throw new BridgeError("failed", "The connection was lost");
        // Another watch request may have registered while the size was read.
        const existing = this.#watches.get(session.id);
        const at = existing?.sentTo ?? size;
        if (existing === undefined) this.#watches.set(session.id, { sentTo: at, busy: false });
        return { at, cursor: `b:${at}` };
      }
      case "unwatch": {
        this.#watches.delete(this.#session(request.id).id);
        return {};
      }
      case "input": {
        const session = this.#session(request.id);
        if (typeof request.data !== "string" || request.data.length === 0)
          throw new BridgeError("bad-request", "Input is empty");
        if (request.data.length > BRIDGE_LIMITS.maxInput)
          throw new BridgeError("too-large", "Input is too large");
        if (session.status !== "running")
          throw new BridgeError("not-running", "The terminal is not running");
        try {
          await this.#manager.write(session.source, request.data);
        } catch {
          throw new BridgeError("failed", "The terminal did not accept the input");
        }
        return {};
      }
      case "key": {
        const session = this.#session(request.id);
        const key = keyName(request.key);
        if (key === undefined) throw new BridgeError("bad-request", "Unknown key");
        if (session.status !== "running")
          throw new BridgeError("not-running", "The terminal is not running");
        try {
          await this.#manager.write(session.source, encodeTerminalKeys(key));
        } catch {
          throw new BridgeError("failed", "The terminal did not accept the key");
        }
        return {};
      }
      case "stop": {
        const session = this.#session(request.id);
        // `stop` keeps the log and the exit status; `delete` would remove both.
        // The manager resolves a named session by its current source, not by id.
        await this.#stopByUser(session);
        return { status: session.status };
      }
      default: {
        throw new BridgeError("bad-request", "Unknown operation");
      }
    }
  }

  async #read(session: TerminalSession, before: string | undefined, limit: number | undefined) {
    const size = (await stat(session.fullOutputPath).catch(() => undefined))?.size;
    if (size === undefined) throw new BridgeError("expired", "The output log is gone");
    let end = size;
    if (before !== undefined) {
      const match = /^b:(\d{1,15})$/u.exec(before);
      if (match === null) throw new BridgeError("bad-request", "Invalid cursor");
      end = Math.min(Number(match[1]), size);
    }
    if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit)))
      throw new BridgeError("bad-request", "Invalid limit");
    // A page of fewer than 4 bytes can lie inside one code point and make no progress.
    const bytes = Math.min(
      Math.max(4, Math.floor(limit ?? BRIDGE_LIMITS.defaultPageBytes)),
      BRIDGE_LIMITS.maxPageBytes,
    );
    const page = await readRange(session.fullOutputPath, Math.max(0, end - bytes), end, {
      startBoundary: true,
    });
    const result: ReadResult = {
      text: page.text,
      from: page.from,
      to: page.to,
      ...(page.from > 0 ? { nextBefore: `b:${page.from}` } : {}),
      size,
      ended: session.status !== "running" && session.status !== "stopping",
    };
    return result;
  }
}

/**
 * Read `[start, end)` of the log as text on code point boundaries. With `startBoundary`, the page
 * also begins at a line start when its first half contains a line break, so pages are contiguous.
 */
async function readRange(
  path: string,
  start: number,
  end: number,
  options: { readonly startBoundary: boolean },
): Promise<{ text: string; from: number; to: number }> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    let from = 0;
    let to = bytesRead;
    // Drop a trailing incomplete UTF-8 sequence; it completes in the next page.
    let tail = to;
    for (let back = 1; back <= 3 && tail - back >= 0; back += 1) {
      const byte = buffer[tail - back] ?? 0;
      if ((byte & 0xc0) === 0x80) continue;
      if (byte >= 0xc0) {
        const need = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
        if (back < need) tail -= back;
      }
      break;
    }
    to = tail;
    while (from < to && ((buffer[from] ?? 0) & 0xc0) === 0x80) from += 1;
    if (options.startBoundary && start > 0) {
      const newline = buffer.indexOf(0x0a, from);
      if (newline >= 0 && newline < (to - from) / 2) from = newline + 1;
    }
    return {
      text: buffer.toString("utf8", from, to),
      from: start + from,
      to: start + to,
    };
  } finally {
    await handle.close();
  }
}

function keyName(key: unknown): string | undefined {
  return typeof key === "string" && Object.hasOwn(KEYS, key) ? KEYS[key as BridgeKey] : undefined;
}

function isRequest(value: unknown): value is BridgeRequest {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.v === BRIDGE_VERSION &&
    typeof record.requestId === "string" &&
    typeof record.op === "string"
  );
}

function signature(item: BridgeItem): string {
  return `${item.status}|${item.name ?? ""}|${item.background}|${item.size}|${item.exitCode ?? ""}|${item.tail.join("\n")}`;
}

function clip(text: string, max: number): { text: string; clipped: boolean } {
  if (text.length <= max) return { text, clipped: false };
  const cut =
    text.charCodeAt(max - 1) >= 0xd800 && text.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
  return { text: `${text.slice(0, cut - 1)}…`, clipped: true };
}
