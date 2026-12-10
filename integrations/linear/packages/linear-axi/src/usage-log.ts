import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const MAX_EVENTS = 50_000;
const BUSY_TIMEOUT_MS = 50;
const pendingDroppedRecords = new Map<string, number>();
const FIELDS = [
  "requests-limit",
  "requests-remaining",
  "requests-reset",
  "complexity-limit",
  "complexity-remaining",
  "complexity-reset",
] as const;
export type LinearQuota = Partial<Record<(typeof FIELDS)[number], number>>;
export type LinearUsagePath = "mcp" | "graphql";
export interface LinearUsageWindow {
  calls: number;
  /** Sum of observed X-Complexity values, or null when none were observed. */
  complexity: number | null;
  unknownComplexity: number;
}
export interface LinearUsageEntry {
  identity: string;
  source: string;
  path: LinearUsagePath;
  tool?: string;
  lastHour: LinearUsageWindow;
  lastDay: LinearUsageWindow;
}
export interface LinearUsageBudget {
  identity: string;
  quota: LinearQuota;
  lastObservedAt: number;
  /** Deficits from individual responses; these are not total spend. */
  deficit: Partial<Record<"requests" | "complexity", { value: number; observedAt: number }>>;
  /** Remote and otherwise unobserved spend cannot be derived from quota headers. */
  unattributed: null;
  unattributedSources: readonly string[];
}
export interface LinearUsageReport {
  entries: LinearUsageEntry[];
  budgets: LinearUsageBudget[];
  /** Counts can be incomplete when the capacity limit was reached during the last day. */
  truncated: boolean;
  /** Lifetime known drops, including unflushed drops in this process. */
  droppedRecords: number;
}

function directoryPath(directory?: string): string {
  return (
    directory ??
    join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "linear-usage")
  );
}

function openDatabase(directory: string): DatabaseSync {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("LINEAR_USAGE_UNSAFE_PATH");
  if (process.platform !== "win32") {
    if (info.uid !== process.getuid?.()) throw new Error("LINEAR_USAGE_UNSAFE_PATH");
    chmodSync(directory, 0o700);
  }
  const file = join(directory, "usage.sqlite");
  // Refuse an existing symlink and create the database private before SQLite opens it.
  const fd = openSync(
    file,
    constants.O_CREAT |
      constants.O_RDWR |
      (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
    0o600,
  );
  closeSync(fd);
  if (process.platform !== "win32") chmodSync(file, 0o600);
  const db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
  try {
    db.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, source TEXT NOT NULL,
        path TEXT NOT NULL, tool TEXT NOT NULL, identity TEXT NOT NULL,
        complexity INTEGER, quota TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_at ON events(at, id);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS probes (identity TEXT PRIMARY KEY, at INTEGER NOT NULL);`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function numberHeader(headers: Headers | undefined, name: string): number | undefined {
  const raw = headers?.get(name);
  if (raw == null || !/^\d{1,15}$/u.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}
function quotaFromHeaders(headers: Headers | undefined): LinearQuota {
  const quota: LinearQuota = {};
  for (const field of FIELDS) {
    const value = numberHeader(headers, `x-ratelimit-${field}`);
    if (value !== undefined) quota[field] = value;
  }
  return quota;
}

/** Best-effort telemetry: never alter the outcome of the Linear operation. */
export function recordLinearUsage(options: {
  source: string;
  path: LinearUsagePath;
  tool?: string;
  identity?: string;
  headers?: Headers;
  directory?: string;
  now?: number;
}): void {
  let db: DatabaseSync | undefined;
  const directory = directoryPath(options.directory);
  try {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(options.source)) return;
    const paths: ReadonlySet<unknown> = new Set(["graphql", "mcp"]);
    if (!paths.has(options.path)) return;
    if (options.tool !== undefined && !/^[a-zA-Z0-9_-]{1,80}$/u.test(options.tool)) return;
    const now = options.now ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0) return;
    const identity = options.identity
      ? createHash("sha256").update(options.identity).digest("hex")
      : "unknown";
    const quota = JSON.stringify(
      options.path === "graphql" ? quotaFromHeaders(options.headers) : {},
    );
    // MCP response headers do not describe the internal GraphQL work.
    const complexity =
      options.path === "graphql" ? numberHeader(options.headers, "x-complexity") : undefined;
    db = openDatabase(directoryPath(options.directory));
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM events WHERE at < ?").run(now - DAY);
      db.prepare(
        "INSERT INTO events(at, source, path, tool, identity, complexity, quota) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        now,
        options.source,
        options.path,
        options.tool ?? "",
        identity,
        complexity ?? null,
        quota,
      );
      const count = db.prepare("SELECT count(*) AS count FROM events").get()?.count as number;
      if (count > MAX_EVENTS) {
        db.prepare(
          "DELETE FROM events WHERE id IN (SELECT id FROM events ORDER BY at, id LIMIT ?)",
        ).run(count - MAX_EVENTS);
        db.prepare(
          "INSERT INTO metadata(key, value) VALUES ('truncated_at', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        ).run(now);
      }
      const dropped = pendingDroppedRecords.get(directory) ?? 0;
      if (dropped) {
        db.prepare(
          "INSERT INTO metadata(key, value) VALUES ('dropped_records', ?) ON CONFLICT(key) DO UPDATE SET value=value+excluded.value",
        ).run(dropped);
      }
      db.exec("COMMIT");
      pendingDroppedRecords.delete(directory);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch {
    pendingDroppedRecords.set(directory, (pendingDroppedRecords.get(directory) ?? 0) + 1);
    // Observability must not turn a successful mutation into a retryable failure.
  } finally {
    try {
      db?.close();
    } catch {
      /* Best effort. */
    }
  }
}

/** Reserve a quota measurement, not permission to make a Linear request. */
export async function reserveLinearUsageProbe(options: {
  identity: string;
  directory?: string;
  now?: number;
}): Promise<boolean> {
  let db: DatabaseSync | undefined;
  try {
    const now = options.now ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0) return false;
    const identity = createHash("sha256").update(options.identity).digest("hex");
    const since = now - 20 * 60 * 1000;
    db = openDatabase(directoryPath(options.directory));
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("DELETE FROM probes WHERE at < ?").run(since);
      const fresh = db
        .prepare(
          "SELECT 1 FROM events WHERE identity=? AND path='graphql' AND at >= ? AND at <= ? AND quota <> '{}' LIMIT 1",
        )
        .get(identity, since, now);
      const attempted = db
        .prepare("SELECT 1 FROM probes WHERE identity=? AND at >= ?")
        .get(identity, since);
      if (fresh || attempted) {
        db.exec("COMMIT");
        return false;
      }
      db.prepare(
        "INSERT INTO probes(identity, at) VALUES (?, ?) ON CONFLICT(identity) DO UPDATE SET at=excluded.at",
      ).run(identity, now);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {
      /* Best effort. */
    }
  }
}

function add(window: LinearUsageWindow, complexity: number | null): void {
  window.calls++;
  if (complexity === null) window.unknownComplexity++;
  else window.complexity = (window.complexity ?? 0) + complexity;
}
function emptyWindow(): LinearUsageWindow {
  return { calls: 0, complexity: null, unknownComplexity: 0 };
}

export function readLinearUsage(
  options: { directory?: string; now?: number } = {},
): LinearUsageReport {
  const directory = directoryPath(options.directory);
  if (!existsSync(join(directory, "usage.sqlite")))
    return {
      entries: [],
      budgets: [],
      truncated: false,
      droppedRecords: pendingDroppedRecords.get(directory) ?? 0,
    };
  const db = openDatabase(directory);
  try {
    const now = options.now ?? Date.now();
    const rows = db
      .prepare(`SELECT at, source, path, tool, identity, complexity, quota FROM events
      WHERE at >= ? AND at <= ? ORDER BY at DESC, id DESC`)
      .all(now - DAY, now);
    const entries = new Map<string, LinearUsageEntry>();
    const budgets = new Map<string, LinearUsageBudget>();
    for (const row of rows) {
      const source = row.source as string;
      const path = row.path as LinearUsagePath;
      const tool = row.tool as string;
      const identity = row.identity as string;
      const at = row.at as number;
      const key = JSON.stringify([identity, source, path, tool]);
      let entry = entries.get(key);
      if (!entry) {
        entry = {
          identity,
          source,
          path,
          ...(tool ? { tool } : {}),
          lastHour: emptyWindow(),
          lastDay: emptyWindow(),
        };
        entries.set(key, entry);
      }
      const complexity = row.complexity as number | null;
      add(entry.lastDay, complexity);
      if (at >= now - HOUR) add(entry.lastHour, complexity);
      const observed = JSON.parse(row.quota as string) as LinearQuota;
      if (Object.keys(observed).length) {
        let budget = budgets.get(identity);
        if (!budget) {
          budget = {
            identity,
            quota: {},
            lastObservedAt: at,
            deficit: {},
            unattributed: null,
            unattributedSources: ["Supabase task-memory mirror", "other machines"],
          };
          budgets.set(identity, budget);
        }
        for (const kind of ["requests", "complexity"] as const) {
          const limit = observed[`${kind}-limit`];
          const remaining = observed[`${kind}-remaining`];
          if (
            budget.deficit[kind] === undefined &&
            limit !== undefined &&
            remaining !== undefined &&
            remaining <= limit
          ) {
            budget.deficit[kind] = { value: limit - remaining, observedAt: at };
          }
        }
        for (const field of FIELDS) {
          if (budget.quota[field] === undefined && observed[field] !== undefined)
            budget.quota[field] = observed[field];
        }
      }
    }
    const truncatedAt = db
      .prepare("SELECT value FROM metadata WHERE key='truncated_at'")
      .get()?.value;
    return {
      entries: [...entries.values()],
      budgets: [...budgets.values()],
      truncated: typeof truncatedAt === "number" && truncatedAt >= now - DAY && truncatedAt <= now,
      droppedRecords:
        Number(
          db.prepare("SELECT value FROM metadata WHERE key='dropped_records'").get()?.value ?? 0,
        ) + (pendingDroppedRecords.get(directory) ?? 0),
    };
  } finally {
    db.close();
  }
}
