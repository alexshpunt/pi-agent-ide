import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import type { LspClient } from "./client.ts";
import { LspManager } from "./manager.ts";
import { LspServerRegistry } from "./registry.ts";
import { defaultLspServerLimits, type LspServerLimits } from "./server-limits.ts";
import { LspSharedServers } from "./shared-servers.ts";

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
  const manager = (cwd: string, limits?: LspServerLimits, idleTimeoutMs?: number) => {
    const created = LspManager.init(
      LspServerRegistry.fromConfig(
        {
          version: 1,
          servers: {
            "rust-analyzer": {
              command: [bin],
              rootMarkers: [],
              languages: { rust: { extensions: [".rs"] } },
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
