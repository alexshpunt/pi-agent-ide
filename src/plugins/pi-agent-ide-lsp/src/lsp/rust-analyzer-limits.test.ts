import { AsyncLocalStorage } from "node:async_hooks";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, expect, test, vi } from "vitest";

import { LspClient } from "./client.ts";
import { withLspDocuments } from "./document-leases.ts";
import { LspManager } from "./manager.ts";
import { LspServerRegistry } from "./registry.ts";
import { defaultLspServerLimits, type LspServerLimits } from "./server-limits.ts";
import { LspSharedServers } from "./shared-servers.ts";
import { searchSymbols } from "./symbol-search.ts";

// The sessions here run as a Pi reloaded from a version without holds does: its copy of the
// constants module lacks their names. The hosts are started from disk and have them. A stale module
// copy has no seam to inject it through.
// oxlint-disable-next-line anti-slop/no-module-mocking
vi.mock("./server-request-handlers.mjs", async (original) => {
  const module = await original<Record<string, unknown>>();
  const { SHARED_SERVER_HOLD: _hold, SHARED_SERVER_RELEASE: _release, ...older } = module;
  return older;
});

const SERVER = path.resolve(
  "src/plugins/pi-agent-ide-lsp/src/lsp/test/fixtures/document-lifecycle-server.mjs",
);
const PACKAGE = '[package]\nname = "x"\nversion = "0.1.0"\n';

const directories: string[] = [];
const managers: LspManager[] = [];
const pids = new Set<number>();

afterEach(async () => {
  await Promise.allSettled(managers.splice(0).map((manager) => manager.shutdownAll()));
  await LspManager.resetForTest();
  vi.unstubAllEnvs();
  await Promise.all([...pids].map((pid) => until(() => !alive(pid), 5000).catch(() => void 0)));
  pids.clear();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function alive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A directory with a fake `rust-analyzer` that runs the lifecycle fixture, and shared servers. */
async function machine({ shortLinger = true } = {}) {
  const base = await mkdtemp(path.join(os.tmpdir(), "ra-limits-"));
  directories.push(base);
  const bin = path.join(base, "bin", "rust-analyzer");
  await mkdir(path.dirname(bin), { recursive: true });
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${SERVER}"\n`);
  await chmod(bin, 0o755);
  const sockets = path.join(base, "sockets");
  await mkdir(sockets, { recursive: true, mode: 0o700 });
  // Finished tests must not leave hosts lingering for minutes.
  if (shortLinger) vi.stubEnv("PI_AGENT_IDE_LSP_LINGER_MS", "300");
  const sharedServers = new LspSharedServers({ directory: sockets });

  const write = async (files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(base, name)), { recursive: true });
      await writeFile(path.join(base, name), content);
    }
  };
  /** A session's manager for a working directory. */
  const manager = (
    cwd: string,
    limits?: LspServerLimits,
    idleTimeoutMs?: number,
    language = "rust",
  ) => {
    const created = LspManager.init(
      LspServerRegistry.fromConfig(
        {
          version: 1,
          servers: {
            "rust-analyzer": {
              command: [bin],
              rootMarkers: [],
              languages: { [language]: { extensions: [language === "rust" ? ".rs" : ".ts"] } },
              capabilities: ["diagnostics"],
            },
          },
        },
        cwd,
      ),
      undefined,
      { sharedServers, ...(limits && { limits }), ...(idleTimeoutMs && { idleTimeoutMs }) },
    );
    managers.push(created);
    return created;
  };
  const open = async (owner: LspManager, file: string, cwd: string): Promise<LspClient> => {
    const client = await owner.getOrStart(file, cwd, "symbols");
    if (client === null) throw new Error("No server");
    if (client.pid !== null) pids.add(client.pid);
    return client;
  };
  return { base, write, manager, open };
}

test("every crate of one Cargo workspace uses one server rooted at the workspace root", async () => {
  const { base, write, manager, open } = await machine();
  await write({
    "ws/Cargo.toml": `${PACKAGE}\n[workspace]\nmembers = ["crates/shell", "crates/sys"]\n`,
    "ws/src/lib.rs": "",
    "ws/crates/shell/Cargo.toml": PACKAGE,
    "ws/crates/shell/src/lib.rs": "",
    "ws/crates/sys/Cargo.toml": PACKAGE,
    "ws/crates/sys/src/lib.rs": "",
  });
  const root = path.join(base, "ws");

  // Sessions whose working directories are the root package and each member crate.
  const fromRoot = await open(manager(root), path.join(root, "src/lib.rs"), root);
  const shell = path.join(root, "crates/shell");
  const fromShell = await open(manager(shell), path.join(shell, "src/lib.rs"), shell);
  const sys = path.join(root, "crates/sys");
  const fromSys = await open(manager(sys), path.join(sys, "src/lib.rs"), sys);

  expect(fromShell.rootUri).toBe(fromRoot.rootUri);
  expect(fromSys.rootUri).toBe(fromRoot.rootUri);
  expect(new URL(fromRoot.rootUri).pathname).toBe(root);
  expect(new Set([fromRoot.pid, fromShell.pid, fromSys.pid]).size).toBe(1);
});

test("independent Cargo packages keep their own servers", async () => {
  const { base, write, manager, open } = await machine();
  await write({
    "a/Cargo.toml": PACKAGE,
    "a/src/lib.rs": "",
    "b/Cargo.toml": PACKAGE,
    "b/src/lib.rs": "",
  });
  const [a, b] = [path.join(base, "a"), path.join(base, "b")];

  const first = await open(manager(a), path.join(a, "src/lib.rs"), a);
  const second = await open(manager(b), path.join(b, "src/lib.rs"), b);

  expect(first.rootUri).not.toBe(second.rootUri);
  expect(first.pid).not.toBe(second.pid);
});

test("the manager applies the rust-analyzer maximum across projects", async () => {
  const { base, write, manager, open } = await machine();
  await write({
    "a/Cargo.toml": PACKAGE,
    "a/src/lib.rs": "",
    "b/Cargo.toml": PACKAGE,
    "b/src/lib.rs": "",
  });
  const [a, b] = [path.join(base, "a"), path.join(base, "b")];
  const limits: LspServerLimits = {
    ...defaultLspServerLimits(),
    maxInstances: { "rust-analyzer": 1 },
  };

  const first = await open(manager(a, limits), path.join(a, "src/lib.rs"), a);
  const second = await open(manager(b, limits), path.join(b, "src/lib.rs"), b);

  await until(() => !alive(first.pid));
  expect(alive(second.pid)).toBe(true);
});

/**
 * Two working directories that need their own server while the machine allows one, and a search
 * in either. The server answers workspace symbols.
 */
async function oneSlotSearches() {
  const { base, write, manager } = await machine();
  await write({ "a/note.ts": 'const label = "x";\n', "b/note.ts": 'const label = "y";\n' });
  const python = path.resolve("tests/integration/fixtures/lsp-owner-server.py");
  await writeFile(path.join(base, "bin", "rust-analyzer"), `#!/bin/sh\nexec python3 "${python}"\n`);
  const limits: LspServerLimits = {
    ...defaultLspServerLimits(),
    maxInstances: { "rust-analyzer": 1 },
  };
  const owner = manager(path.join(base, "a"), limits, undefined, "typescript");
  const search = (directory: "a" | "b") =>
    withLspDocuments(() =>
      searchSymbols("label", path.join(base, directory), 10, undefined, { path: "note.ts" }, owner),
    );
  // Runs a search as its own operation even when started from inside another one.
  const outside = AsyncLocalStorage.snapshot();
  return { base, owner, search, separately: () => outside(search, "b") };
}

test("a search keeps its server when another search asks for the only slot", async () => {
  const { owner, search, separately } = await oneSlotSearches();
  const start = owner.getOrStart.bind(owner);
  let other: ReturnType<typeof search> | undefined;
  vi.spyOn(owner, "getOrStart").mockImplementationOnce(async (...args) => {
    const client = await start(...args);
    // The other search asks for the slot after this one got its server.
    other = separately();
    other.catch(() => void 0);
    await Promise.race([other, new Promise((resolve) => setTimeout(resolve, 1500))]);
    return client;
  });

  expect((await search("a")).hits.length).toBeGreaterThan(0);
  expect((await other)?.hits.length).toBeGreaterThan(0);
});

test("a search keeps its server when another search asks for the slot while it starts", async () => {
  const { search, separately } = await oneSlotSearches();
  // eslint-disable-next-line typescript/unbound-method -- called with the registry below
  const attach = LspSharedServers.prototype.attach;
  let other: ReturnType<typeof search> | undefined;
  vi.spyOn(LspSharedServers.prototype, "attach").mockImplementationOnce(async function (
    this: LspSharedServers,
    request,
  ) {
    const stream = await attach.call(this, request);
    // The other search asks for the slot before this session initialized with the server.
    other = separately();
    other.catch(() => void 0);
    await Promise.race([other, new Promise((resolve) => setTimeout(resolve, 1500))]);
    return stream;
  });

  expect((await search("a")).hits.length).toBeGreaterThan(0);
  expect((await other)?.hits.length).toBeGreaterThan(0);
});

test("a search starts its server again when it stopped before the search could hold it", async () => {
  const { search, separately } = await oneSlotSearches();
  // eslint-disable-next-line typescript/unbound-method -- called with the client below
  const hold = LspClient.prototype.hold;
  let other: number | undefined;
  vi.spyOn(LspClient.prototype, "hold").mockImplementationOnce(async function (
    this: LspClient,
    signal,
  ) {
    // The other search takes the slot before this one holds its server.
    other = (await separately()).hits.length;
    return hold.call(this, signal);
  });

  expect((await search("a")).hits.length).toBeGreaterThan(0);
  expect(other).toBeGreaterThan(0);
});

test("a search goes on when a connected host gives no hold", async () => {
  const { base, owner, search } = await oneSlotSearches();
  const client = await owner.getOrStart(".ts", path.join(base, "a"), "symbols");
  assert(client !== null);
  const connection: { sendRequest(method: string, ...rest: unknown[]): Promise<unknown> } | null =
    client["_connection"];
  assert(connection !== null);
  const send = connection.sendRequest.bind(connection);
  let refused = 0;
  vi.spyOn(connection, "sendRequest").mockImplementation((method, ...rest) => {
    if (method !== "pi/holdServer") return send(method, ...rest);
    refused++;
    return Promise.reject(new Error("No hold"));
  });

  expect((await search("a")).hits.length).toBeGreaterThan(0);
  expect(refused).toBe(1);
}, 30_000);

test("rust-analyzer stops after its idle total even when the general timeout is long", async () => {
  const { base, write, manager, open } = await machine({ shortLinger: false });
  await write({ "a/Cargo.toml": PACKAGE, "a/src/lib.rs": "" });
  const cwd = path.join(base, "a");
  const limits: LspServerLimits = {
    ...defaultLspServerLimits(),
    idleTotalMs: { "rust-analyzer": 800 },
  };
  const owner = manager(cwd, limits, 60_000);

  const started = Date.now();
  const client = await open(owner, path.join(cwd, "src/lib.rs"), cwd);
  // The client forgets the process once its session releases it.
  const pid = client.pid;
  await until(() => !alive(pid));

  // The session releases the server after half the total and the host stops it after the rest.
  expect(Date.now() - started).toBeGreaterThanOrEqual(700);
  expect(Date.now() - started).toBeLessThan(800 + 3000);
});
