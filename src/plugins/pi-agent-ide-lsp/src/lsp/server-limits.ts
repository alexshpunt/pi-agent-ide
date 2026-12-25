import type { SharedServerLimits } from "./shared-servers.ts";

/** IDE settings that bound the memory language servers use; see docs/configuration.md. */
export const RUST_ANALYZER_MAX_INSTANCES_SETTING = "lsp.rust-analyzer.max-instances";
export const RUST_ANALYZER_IDLE_TIMEOUT_SETTING = "lsp.rust-analyzer.idle-timeout";
export const TYPESCRIPT_MAX_INSTANCES_SETTING = "lsp.typescript.max-instances";
export const LSP_LOW_MEMORY_SETTING = "lsp.low-memory-threshold";
export const LSP_RESTART_MEMORY_SETTING = "lsp.restart-above-memory";

export const DEFAULT_RUST_ANALYZER_MAX_INSTANCES = "2";
export const DEFAULT_RUST_ANALYZER_IDLE_MINUTES = "5";
/** The one place of this default: the settings list takes it from here. */
export const DEFAULT_TYPESCRIPT_MAX_INSTANCES = "4";
export const DEFAULT_LOW_MEMORY_GIGABYTES = "3";
export const DEFAULT_RESTART_MEMORY_GIGABYTES = "8";

/** How long a request waits for a free slot when every instance of a limited server is busy. */
const SLOT_WAIT_MS = 10_000;
const BYTES_PER_GIGABYTE = 1024 ** 3;
/** The server of TypeScript, JavaScript and Vue. */
const TYPESCRIPT_SERVER = "typescript-language-server";
const MAX_INSTANCES_SETTINGS: Readonly<Record<string, string>> = {
  "rust-analyzer": RUST_ANALYZER_MAX_INSTANCES_SETTING,
  [TYPESCRIPT_SERVER]: TYPESCRIPT_MAX_INSTANCES_SETTING,
};

/** What the settings say about the language servers of one machine. */
export interface LspServerLimits {
  /** Servers that run at most this many times at once on the machine, by executable name. */
  readonly maxInstances: Readonly<Record<string, number>>;
  /** Total idle time after which a server stops, by executable name; others use `lsp.idle-timeout`. */
  readonly idleTotalMs: Readonly<Record<string, number>>;
  readonly lowAvailableBytes: number;
  readonly restartRssBytes: number;
}

/** Raw setting values; an empty value means the default. */
export interface LspLimitSettings {
  readonly rustAnalyzerMaxInstances: string;
  readonly rustAnalyzerIdleMinutes: string;
  readonly typescriptMaxInstances: string;
  readonly lowMemoryGigabytes: string;
  readonly restartMemoryGigabytes: string;
}

/** Read the limit settings; a malformed one is reported by name. */
export function lspServerLimits(values: LspLimitSettings): LspServerLimits {
  return {
    maxInstances: {
      "rust-analyzer": nonNegativeNumber(
        RUST_ANALYZER_MAX_INSTANCES_SETTING,
        values.rustAnalyzerMaxInstances,
        DEFAULT_RUST_ANALYZER_MAX_INSTANCES,
        true,
      ),
      [TYPESCRIPT_SERVER]: nonNegativeNumber(
        TYPESCRIPT_MAX_INSTANCES_SETTING,
        values.typescriptMaxInstances,
        DEFAULT_TYPESCRIPT_MAX_INSTANCES,
        true,
      ),
    },
    idleTotalMs: {
      "rust-analyzer": Math.round(
        positiveNumber(
          RUST_ANALYZER_IDLE_TIMEOUT_SETTING,
          values.rustAnalyzerIdleMinutes,
          DEFAULT_RUST_ANALYZER_IDLE_MINUTES,
        ) * 60_000,
      ),
    },
    lowAvailableBytes: Math.round(
      nonNegativeNumber(
        LSP_LOW_MEMORY_SETTING,
        values.lowMemoryGigabytes,
        DEFAULT_LOW_MEMORY_GIGABYTES,
      ) * BYTES_PER_GIGABYTE,
    ),
    restartRssBytes: Math.round(
      nonNegativeNumber(
        LSP_RESTART_MEMORY_SETTING,
        values.restartMemoryGigabytes,
        DEFAULT_RESTART_MEMORY_GIGABYTES,
      ) * BYTES_PER_GIGABYTE,
    ),
  };
}

/** Defaults, for a workspace without an Agent IDE settings host. */
export function defaultLspServerLimits(): LspServerLimits {
  return lspServerLimits({
    rustAnalyzerMaxInstances: "",
    rustAnalyzerIdleMinutes: "",
    typescriptMaxInstances: "",
    lowMemoryGigabytes: "",
    restartMemoryGigabytes: "",
  });
}

/**
 * The limits the shared host enforces for a server of this executable name.
 *
 * A TypeScript server counts as in use for `idleTimeoutMs` after its last request: agents pause
 * that long between two edits, and a server stopped in the pause only loads its project again. It
 * does not stop for memory pressure while in use, and the diagnostics of an edit neither evict it
 * nor wait for a slot. Other servers yield after the host's default and are waited for.
 */
export function sharedServerLimits(
  limits: LspServerLimits,
  executable: string,
  request: { readonly idleTimeoutMs?: number; readonly diagnostics?: boolean } = {},
): SharedServerLimits {
  const maxInstances = limits.maxInstances[executable];
  const setting = MAX_INSTANCES_SETTINGS[executable];
  const inUseMs = executable === TYPESCRIPT_SERVER ? request.idleTimeoutMs : undefined;
  const atOnce = inUseMs !== undefined && request.diagnostics === true;
  return {
    ...(maxInstances !== undefined && maxInstances > 0 && { maxInstances }),
    ...(setting !== undefined && { setting }),
    waitMs: atOnce ? 0 : SLOT_WAIT_MS,
    ...(atOnce && { evictIdleMs: inUseMs }),
    ...(inUseMs !== undefined && { pressureIdleMs: inUseMs }),
    lowAvailableBytes: limits.lowAvailableBytes,
    restartRssBytes: limits.restartRssBytes,
  };
}

/**
 * The idle times of a server with its own total: a session releases it after the first half and
 * the host stops it after the second, so the server stops after the total at the latest.
 */
export function splitIdleTotal(totalMs: number): { sessionMs: number; lingerMs: number } {
  const sessionMs = Math.ceil(totalMs / 2);
  return { sessionMs, lingerMs: Math.max(1, totalMs - sessionMs) };
}

function parse(value: string, fallback: string): number {
  const text = value.trim() === "" ? fallback : value.trim();
  return text === "" ? Number.NaN : Number(text);
}

function positiveNumber(id: string, value: string, fallback: string): number {
  const number = parse(value, fallback);
  if (!Number.isFinite(number) || number <= 0)
    throw new Error(`Invalid ${id} setting "${value}": use a positive number.`);
  return number;
}

function nonNegativeNumber(id: string, value: string, fallback: string, integer = false): number {
  const number = parse(value, fallback);
  if (!Number.isFinite(number) || number < 0 || (integer && !Number.isInteger(number)))
    throw new Error(
      `Invalid ${id} setting "${value}": use ${integer ? "a whole number" : "a number"} of 0 or more; 0 turns the limit off.`,
    );
  return number;
}
