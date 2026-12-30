import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { findRepositoryRoot } from "#scripts/repository-root.ts";
import { requestDiagnostics } from "#src/plugins/pi-agent-ide-lsp/src/lsp/diagnostics.ts";
import { withLspDocuments } from "#src/plugins/pi-agent-ide-lsp/src/lsp/document-leases.ts";
import type * as ServerLimits from "#src/plugins/pi-agent-ide-lsp/src/lsp/server-limits.ts";
import { LspManager } from "#src/plugins/pi-agent-ide-lsp/src/lsp/manager.ts";
import { LspServerRegistry } from "#src/plugins/pi-agent-ide-lsp/src/lsp/registry.ts";
import { LspSharedServers } from "#src/plugins/pi-agent-ide-lsp/src/lsp/shared-servers.ts";
import { LspRequests } from "#src/plugins/pi-agent-ide-lsp/src/lsp-request.ts";
import { descendants, listProcesses, memAvailableBytes } from "./proc.ts";
import { median, type RunResult, type WorktreeResult } from "./results.ts";

const usage = `Usage: node benchmarks/lsp-memory/cli.ts --worktrees <dir,dir,...> --variant <name> [options]

Starts rust-analyzer for each worktree through this checkout's LSP plugin and shared server host,
asks the same workspace-symbol and diagnostics questions in each, and records the memory of the
language servers, the time to the first answer and the answers themselves. Run it from the checkout
whose code is measured, on a machine that can hold the servers (never on a busy laptop).

  --worktrees <list>       Comma-separated project roots (separate checkouts of one Rust workspace)
  --variant <name>         Label of this run
  --merge <json>           JSON merged into the built-in rust-analyzer initializationOptions
  --manager-options <json> Extra LspManager options
  --limits <json>          Server limits of a checkout that has them: {} for its defaults, or
                           overrides such as {"maxInstances":2,"lowMemoryGb":0,"restartGb":8}
  --sequential             Ask the worktrees one after another (default: all at once)
  --root-mode <mode>       cwd: every file uses its worktree root (a session working in that
                           worktree); nearest: every file uses its nearest Cargo.toml, as for files
                           outside the session directory (default cwd)
  --settle <seconds>       Sampling time after the last answer (default 60)
  --stop-available-mb <n>  Stop the run and kill its own servers when MemAvailable falls below this
                           (default 2500)
  --out <dir>              Output directory (default .tmp/lsp-memory/<variant>)
  --help                   Show this help`;

/** Workspace-symbol queries each worktree answers, in order; the first one times the first result. */
const QUERIES = [
  "CopyLayoutOptionsError",
  "ConnectionChoices",
  "FrozenComponentRegistry",
  "OptionAsAlt",
];
/** Files whose diagnostics each worktree reports, relative to the worktree. */
const DIAGNOSTIC_FILES = [
  "src/settings.rs",
  "crates/herdr-shell/src/policy.rs",
  "crates/herdr-shell/src/component_registry.rs",
];
const SAMPLE_INTERVAL_MS = 1000;
const STEADY_SAMPLES = 20;
const LOADING_RETRIES = 40;
/** Requests that waited for a free server slot and asked again (limits of a newer checkout). */
let limitWaits = 0;
const MiB = 1_048_576;

const repositoryRoot = findRepositoryRoot(import.meta.url);

const { values } = parseArgs({
  options: {
    worktrees: { type: "string" },
    variant: { type: "string" },
    merge: { type: "string", default: "{}" },
    "manager-options": { type: "string", default: "{}" },
    limits: { type: "string" },
    sequential: { type: "boolean", default: false },
    "root-mode": { type: "string", default: "cwd" },
    settle: { type: "string", default: "60" },
    "stop-available-mb": { type: "string", default: "2500" },
    out: { type: "string" },
    help: { type: "boolean", default: false },
  },
});
if (values.help || !values.worktrees || !values.variant) {
  console.log(usage);
  process.exit(values.help ? 0 : 2);
}
const worktrees = values.worktrees.split(",").map((directory) => path.resolve(directory));
const variant = values.variant;
const rootMode = values["root-mode"] === "nearest" ? "nearest" : "cwd";
const settleSeconds = Number(values.settle);
const stopAvailableBytes = Number(values["stop-available-mb"]) * MiB;
const out = path.resolve(values.out ?? path.join(".tmp", "lsp-memory", variant));
const merge = JSON.parse(values.merge) as Record<string, unknown>;
const managerOptions = JSON.parse(values["manager-options"]) as Record<string, unknown>;
if (values.limits !== undefined) {
  // Only checkouts that have server limits can import this module.
  const { defaultLspServerLimits } = (await import(
    pathToFileURL(
      path.join(repositoryRoot, "src/plugins/pi-agent-ide-lsp/src/lsp/server-limits.ts"),
    ).href
  )) as typeof ServerLimits;
  const overrides = JSON.parse(values.limits) as {
    maxInstances?: number;
    idleMinutes?: number;
    lowMemoryGb?: number;
    restartGb?: number;
  };
  const defaults = defaultLspServerLimits();
  managerOptions.limits = {
    maxInstances: {
      "rust-analyzer": overrides.maxInstances ?? defaults.maxInstances["rust-analyzer"],
    },
    idleTotalMs: {
      "rust-analyzer":
        overrides.idleMinutes === undefined
          ? defaults.idleTotalMs["rust-analyzer"]
          : overrides.idleMinutes * 60_000,
    },
    lowAvailableBytes:
      overrides.lowMemoryGb === undefined
        ? defaults.lowAvailableBytes
        : overrides.lowMemoryGb * 1024 ** 3,
    restartRssBytes:
      overrides.restartGb === undefined
        ? defaults.restartRssBytes
        : overrides.restartGb * 1024 ** 3,
  };
}

// The shared host reads this when a session attaches; a short linger frees the servers at the end.
process.env.PI_AGENT_IDE_LSP_LINGER_MS = "1000";

await mkdir(out, { recursive: true });
// Own socket directory: this run never meets another Pi's shared hosts or servers. Kept short
// because socket paths are limited to about 100 bytes.
const sharedDirectory = path.join(os.tmpdir(), `lspmem-${process.pid}`);
await rm(sharedDirectory, { recursive: true, force: true });
const sharedServers = new LspSharedServers({ directory: sharedDirectory });

type JsonObject = Record<string, unknown>;
function deepMerge(base: unknown, extra: unknown): unknown {
  if (typeof base !== "object" || base === null || Array.isArray(base)) return extra;
  if (typeof extra !== "object" || extra === null || Array.isArray(extra)) return extra;
  const result: JsonObject = { ...(base as JsonObject) };
  for (const [key, value] of Object.entries(extra as JsonObject))
    result[key] = key in result ? deepMerge(result[key], value) : value;
  return result;
}

const builtIn = JSON.parse(
  await readFile(
    path.join(repositoryRoot, "packages/agent-ide-axi/src/api/tool-config/lsp-servers.json"),
    "utf8",
  ),
) as { servers: Record<string, JsonObject> };
const baseServer = builtIn.servers["rust-analyzer"];
if (!baseServer) throw new Error("No built-in rust-analyzer entry");
const server = {
  ...baseServer,
  initializationOptions: deepMerge(baseServer.initializationOptions ?? {}, merge),
};

const managers = new Map<string, LspManager>();
function managerFor(root: string): LspManager {
  let manager = managers.get(root);
  if (!manager) {
    const registry = LspServerRegistry.fromConfig(
      { version: 1, servers: { "rust-analyzer": server } } as never,
      root,
    );
    manager = LspManager.init(registry, undefined, {
      idleTimeoutMs: 10 * 60_000,
      sharedServers,
      ...managerOptions,
    });
    managers.set(root, manager);
  }
  return manager;
}

/** The project root a file uses: the worktree, or its nearest Cargo.toml in `nearest` mode. */
function rootOf(worktree: string, file: string): string {
  if (rootMode === "cwd") return worktree;
  let directory = path.dirname(path.join(worktree, file));
  while (directory !== worktree && !existsSync(path.join(directory, "Cargo.toml")))
    directory = path.dirname(directory);
  return directory;
}

// ── sampling ─────────────────────────────────────────────────────────────────────────────────

interface Sample {
  readonly t: number;
  /** RSS of each worktree's rust-analyzer processes and their children, by worktree. */
  readonly rss: ReadonlyMap<string, number>;
  readonly processes: number;
  readonly memAvailableBytes: number;
}
const samples: Sample[] = [];
const ownPids = new Set<number>();
const abortController = new AbortController();
let aborted: string | undefined;
/** Samples taken until the end of the settle time or the abort; steady memory is read from them. */
let settledSamples: number | undefined;

const worktreeOf = (cwd: string) =>
  worktrees.find((directory) => cwd === directory || cwd.startsWith(`${directory}${path.sep}`));

/** Stop the servers this run started and no others: their working directory is in a worktree. */
async function killOwn(): Promise<void> {
  for (const pid of ownPids) {
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => "");
    if (worktreeOf(cwd) === undefined) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

async function sample(): Promise<void> {
  const [processes, available] = await Promise.all([listProcesses(), memAvailableBytes()]);
  const byPid = new Map(processes.map((info) => [info.pid, info]));
  const rss = new Map<string, number>();
  let count = 0;
  for (const info of processes) {
    if (!info.comm.startsWith("rust-analyzer")) continue;
    // Only servers whose working directory is inside one of this run's worktrees count and may
    // be stopped by this run; other agents' servers are never touched.
    const worktree = worktreeOf(info.cwd);
    if (!worktree) continue;
    count++;
    ownPids.add(info.pid);
    let total = 0;
    for (const pid of descendants(processes, info.pid)) total += byPid.get(pid)?.rssBytes ?? 0;
    rss.set(worktree, (rss.get(worktree) ?? 0) + total);
  }
  samples.push({ t: Date.now(), rss, processes: count, memAvailableBytes: available });
  if (available < stopAvailableBytes && aborted === undefined) {
    aborted = `MemAvailable fell to ${Math.round(available / MiB)} MB (limit ${Math.round(stopAvailableBytes / MiB)} MB)`;
    console.error(`ABORT: ${aborted}`);
    settledSamples = samples.length;
    await killOwn();
    abortController.abort(new Error(aborted));
  }
}
const sampler = setInterval(() => void sample().catch(() => undefined), SAMPLE_INTERVAL_MS);

// ── questions ────────────────────────────────────────────────────────────────────────────────

const relative = (worktree: string, source: string) =>
  path.relative(worktree, source).split(path.sep).join("/");

/** Ask again while the server reports that it is still loading the project. */
async function untilLoaded<T>(run: () => Promise<T>): Promise<{ value: T; retries: number }> {
  for (let retries = 0; ; retries++) {
    try {
      // Like every tool call: documents opened for the question close when it finishes, so the
      // server counts as idle between questions.
      return { value: await withLspDocuments(run), retries };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      // A full class makes the request wait; when its wait ends, a client asks again.
      if (code === "SERVER_LIMIT") limitWaits++;
      const retry = code === "SERVER_LOADING" || code === "SERVER_LIMIT";
      if (!retry || retries >= LOADING_RETRIES) throw error;
    }
  }
}

const symbolsSchema = Type.Array(
  Type.Object({
    name: Type.String(),
    kind: Type.Number(),
    location: Type.Object({
      uri: Type.String(),
      range: Type.Object({
        start: Type.Object({ line: Type.Number(), character: Type.Number() }),
      }),
    }),
  }),
);

async function ask(worktree: string): Promise<WorktreeResult> {
  const signal = abortController.signal;
  const started = Date.now();
  const queries: JsonObject = {};
  const diagnostics: JsonObject = {};
  const queryMs: number[] = [];
  const diagnosticMs: number[] = [];
  let retries = 0;
  let firstResultMs: number | undefined;
  for (const query of QUERIES) {
    const begin = Date.now();
    const manager = managerFor(rootOf(worktree, "src/settings.rs"));
    const { value: found, retries: used } = await untilLoaded(() =>
      new LspRequests(async () => manager).send(
        { method: "workspace/symbol", params: { query } },
        manager.workspaceRoot,
        signal,
      ),
    );
    retries += used;
    queryMs.push(Date.now() - begin);
    firstResultMs ??= Date.now() - started;
    if (!Value.Check(symbolsSchema, found)) throw new Error(`Unexpected answer to ${query}`);
    queries[query] = found
      .map(({ name, kind, location }) => ({
        name,
        kind,
        source: relative(worktree, fileURLToPath(location.uri)),
        ...location.range.start,
      }))
      .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  for (const file of DIAGNOSTIC_FILES) {
    const begin = Date.now();
    const manager = managerFor(rootOf(worktree, file));
    const { value: report, retries: used } = await untilLoaded(async () => {
      const opened = await manager.openFile(
        path.join(worktree, file),
        manager.workspaceRoot,
        "diagnostics",
        signal,
      );
      if (!opened) throw new Error(`No server for ${file}`);
      try {
        return await requestDiagnostics(opened.client, opened.uri, opened.languageId, { signal });
      } finally {
        opened.client.closeDocument(opened.uri);
      }
    });
    retries += used;
    diagnosticMs.push(Date.now() - begin);
    diagnostics[file] = {
      complete: report.complete,
      diagnostics: report.diagnostics
        .map((diagnostic) => ({ ...diagnostic }))
        .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    };
  }
  const answers = { queries, diagnostics };
  return {
    worktree,
    firstResultMs: firstResultMs ?? 0,
    queryMs,
    diagnosticMs,
    totalMs: Date.now() - started,
    loadingRetries: retries,
    answersHash: createHash("sha256").update(JSON.stringify(answers)).digest("hex").slice(0, 16),
    answers,
    peakRssBytes: 0,
    steadyRssBytes: 0,
  };
}

// ── run ──────────────────────────────────────────────────────────────────────────────────────

const runStart = Date.now();
const results: WorktreeResult[] = [];
let failure: string | undefined;
try {
  if (values.sequential) for (const worktree of worktrees) results.push(await ask(worktree));
  else results.push(...(await Promise.all(worktrees.map((worktree) => ask(worktree)))));
  console.error(`answers ready after ${Math.round((Date.now() - runStart) / 1000)} s; settling`);
  await new Promise((resolve) => setTimeout(resolve, settleSeconds * 1000));
} catch (error) {
  failure = aborted ?? (error instanceof Error ? error.message : String(error));
  console.error(`FAILED: ${failure}`);
}
clearInterval(sampler);
settledSamples ??= samples.length;
await sample().catch(() => undefined);

// ── cleanup: only this run's own servers ─────────────────────────────────────────────────────

await Promise.allSettled([...managers.values()].map((manager) => manager.shutdownAll()));
for (let waited = 0; waited < 20; waited++) {
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const alive = (await listProcesses()).filter(
    (info) => ownPids.has(info.pid) && worktreeOf(info.cwd) !== undefined,
  );
  if (alive.length === 0) break;
  if (waited === 19) await killOwn();
}
await rm(sharedDirectory, { recursive: true, force: true });

// ── summary ──────────────────────────────────────────────────────────────────────────────────

const series = (worktree: string) => samples.map((entry) => entry.rss.get(worktree) ?? 0);
const total = samples.map((entry) =>
  [...entry.rss.values()].reduce((sum, value) => sum + value, 0),
);
const steadyOf = (numbers: readonly number[]) =>
  median(numbers.slice(0, settledSamples ?? numbers.length).slice(-STEADY_SAMPLES));
for (const result of results) {
  result.peakRssBytes = Math.max(0, ...series(result.worktree));
  result.steadyRssBytes = steadyOf(series(result.worktree));
}
const name = (worktree: string) => path.basename(worktree);
const summary: RunResult = {
  variant,
  merge,
  managerOptions,
  rootMode,
  concurrent: !values.sequential,
  repository: repositoryRoot,
  rustAnalyzerOptions: server.initializationOptions,
  worktrees: results,
  perWorktreePeakMiB: Object.fromEntries(
    worktrees.map((worktree) => [
      name(worktree),
      Math.round(Math.max(0, ...series(worktree)) / MiB),
    ]),
  ),
  perWorktreeSteadyMiB: Object.fromEntries(
    worktrees.map((worktree) => [name(worktree), Math.round(steadyOf(series(worktree)) / MiB)]),
  ),
  totalPeakMiB: Math.round(Math.max(0, ...total) / MiB),
  totalSteadyMiB: Math.round(steadyOf(total) / MiB),
  maxConcurrentServers: Math.max(0, ...samples.map((entry) => entry.processes)),
  limitWaits,
  minMemAvailableMiB: Math.round(
    Math.min(...samples.map((entry) => entry.memAvailableBytes)) / MiB,
  ),
  durationMs: Date.now() - runStart,
  ...(failure !== undefined && { failure }),
  ...(aborted !== undefined && { memoryGuard: aborted }),
};
await writeFile(path.join(out, "result.json"), `${JSON.stringify(summary, null, 2)}\n`);
await writeFile(
  path.join(out, "samples.json"),
  JSON.stringify(
    samples.map((entry) => ({
      t: entry.t - runStart,
      memAvailableMiB: Math.round(entry.memAvailableBytes / MiB),
      processes: entry.processes,
      rssMiB: Object.fromEntries(
        [...entry.rss].map(([worktree, bytes]) => [name(worktree), Math.round(bytes / MiB)]),
      ),
    })),
  ),
);
console.log(
  JSON.stringify(
    { ...summary, worktrees: results.map(({ answers: _answers, ...rest }) => rest) },
    null,
    2,
  ),
);
process.exit(failure === undefined ? 0 : 1);
