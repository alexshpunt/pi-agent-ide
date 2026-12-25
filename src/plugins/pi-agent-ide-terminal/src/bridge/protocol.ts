/**
 * Terminal bridge v1 (spike): a private JSONL channel from the terminal plugin to the GUI broker.
 *
 * One record is one JSON object terminated by LF. The plugin dials a Unix socket that the broker
 * created before it started Pi; the broker never dials into Pi. Commands, cwd, output and input
 * are sensitive: nothing on this channel is logged or persisted.
 */

export const BRIDGE_VERSION = 1;

/** Environment variables that carry the endpoint. The plugin removes them after reading. */
export const BRIDGE_SOCKET_ENV = "PI_AGENT_IDE_TERMINAL_BRIDGE";
export const BRIDGE_TOKEN_ENV = "PI_AGENT_IDE_TERMINAL_BRIDGE_TOKEN";

export const BRIDGE_LIMITS = {
  /** Largest record the plugin writes or accepts, in UTF-16 code units, excluding LF. */
  maxRecord: 256 * 1024,
  /** The plugin stops sending intermediate records when this many bytes are queued on the socket. */
  maxQueuedBytes: 1024 * 1024,
  /** Largest `read` page and `output` push, in bytes of the log file. */
  maxPageBytes: 128 * 1024,
  defaultPageBytes: 64 * 1024,
  /** Largest input text, in UTF-16 code units. */
  maxInput: 16 * 1024,
  /** Most requests the plugin handles at once; further requests are refused. */
  maxPendingRequests: 16,
  /** Minimum time between two records about one terminal's output. */
  coalesceMs: 100,
  /** A watcher that falls further behind than this skips ahead and reports a gap. */
  maxWatchLagBytes: 256 * 1024,
  /** Longest command and cwd text sent in an item; longer text is cut and flagged. */
  maxCommand: 1000,
  maxCwd: 500,
  maxTailLine: 200,
  reconnectMinMs: 250,
  reconnectMaxMs: 2000,
} as const;

export type BridgeTerminalStatus =
  | "running"
  | "stopping"
  | "completed"
  | "failed"
  | "stopped"
  | "cancelled"
  | "lost";

/** What the dock needs. The immutable `id` is the cross-layer key, never `source`. */
export interface BridgeItem {
  readonly id: string;
  readonly source: string;
  readonly name?: string;
  readonly shell: string;
  /** Command syntax of the shell, for the prompt glyph; `shell` is a display name only. */
  readonly family?: "posix" | "powershell" | "cmd";
  readonly cwd: string;
  readonly command: string;
  readonly clipped?: true;
  readonly background: boolean;
  readonly status: BridgeTerminalStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly exitCode?: number;
  readonly signal?: number;
  /** The last two non-empty display lines. */
  readonly tail: readonly string[];
  /** Total bytes in the output log so far; changes with every new output. */
  readonly size: number;
  /** Origin for linking the item to its tool row. Absent for terminals of other sessions. */
  readonly origin?: { readonly toolCallId: string; readonly parentToolCallId: string };
}

export type BridgeKey = "interrupt" | "eof";

/** Plugin to broker, unsolicited. */
export type BridgePush =
  | {
      readonly v: 1;
      readonly type: "hello";
      readonly token: string;
      readonly bridgeId: string;
      readonly pid: number;
    }
  | {
      readonly v: 1;
      readonly type: "snapshot";
      readonly generation: string;
      readonly seq: number;
      readonly owner: string | null;
      readonly items: readonly BridgeItem[];
    }
  | {
      readonly v: 1;
      readonly type: "changed";
      readonly generation: string;
      readonly seq: number;
      readonly item: BridgeItem;
    }
  | {
      readonly v: 1;
      readonly type: "removed";
      readonly generation: string;
      readonly seq: number;
      readonly id: string;
    }
  | {
      readonly v: 1;
      readonly type: "output";
      readonly generation: string;
      readonly id: string;
      readonly from: number;
      readonly to: number;
      readonly text: string;
      /** Output between the previous push and `from` was skipped to stay bounded. */
      readonly gap?: true;
    };

export type BridgeRequest =
  | {
      readonly v: 1;
      readonly requestId: string;
      readonly op: "read";
      readonly id: string;
      readonly before?: string;
      readonly limit?: number;
    }
  | {
      readonly v: 1;
      readonly requestId: string;
      readonly op: "watch" | "unwatch" | "stop";
      readonly id: string;
    }
  | {
      readonly v: 1;
      readonly requestId: string;
      readonly op: "input";
      readonly id: string;
      readonly data: string;
    }
  | {
      readonly v: 1;
      readonly requestId: string;
      readonly op: "key";
      readonly id: string;
      readonly key: BridgeKey;
    };

export type BridgeErrorCode =
  | "bad-request"
  | "not-found"
  | "expired"
  | "not-running"
  | "too-large"
  | "busy"
  | "failed";

export type BridgeResponse =
  | { readonly v: 1; readonly requestId: string; readonly ok: true; readonly result: unknown }
  | {
      readonly v: 1;
      readonly requestId: string;
      readonly ok: false;
      readonly error: { readonly code: BridgeErrorCode; readonly message: string };
    };

export interface ReadResult {
  readonly text: string;
  /** Byte range of the log covered by `text`. */
  readonly from: number;
  readonly to: number;
  /** Cursor for the page before this one; absent at the start of the log. */
  readonly nextBefore?: string;
  readonly size: number;
  readonly ended: boolean;
}
