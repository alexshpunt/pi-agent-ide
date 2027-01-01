import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { URI } from "vscode-uri";
import { afterEach, expect, test } from "vitest";

import { LspClient } from "./client.ts";
import { takeServerNotices } from "./server-notices.ts";
import {
  LspSharedServers,
  SharedServerLimitError,
  type SharedServerLimits,
} from "./shared-servers.ts";

const SERVER = path.resolve(
  "packages/agent-ide-axi/src/lsp/servers/test/fixtures/document-lifecycle-server.mjs",
);

const clients: LspClient[] = [];
const pids = new Set<number>();
const directories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.shutdown()));
  // A server outlives its last session for the linger time.
  await Promise.all([...pids].map((pid) => until(() => !alive(pid), 5000).catch(() => void 0)));
  pids.clear();
  takeServerNotices();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/** One machine: a socket directory that its sessions share, and a project root per server. */
async function machine() {
  // Socket paths have a short length limit, so they live in the system temporary directory.
  const sockets = await mkdtemp(path.join(os.tmpdir(), "lsp-limits-"));
  directories.push(sockets);
  let projects = 0;
  return {
    /** A Pi session of this machine: its own attach point to the shared hosts. */
    session: () => new LspSharedServers({ directory: sockets }),
    project: async () => {
      const root = path.join(sockets, `project-${++projects}`);
      await mkdir(root, { recursive: true });
      return root;
    },
  };
}

const limits = (overrides: Partial<SharedServerLimits> = {}): SharedServerLimits => ({
  maxInstances: 2,
  waitMs: 3000,
  lowAvailableBytes: 0,
  restartRssBytes: 0,
  monitorMs: 100,
  ...overrides,
});

async function start(
  root: string,
  sharing: LspSharedServers,
  serverLimits: SharedServerLimits,
  extra: { idleTimeoutMs?: number; lingerMs?: number; onIdle?: () => void } = {},
): Promise<LspClient> {
  const client = new LspClient({
    serverId: "fixture",
    rootUri: URI.file(root).toString(),
    command: [process.execPath, SERVER],
    sharedServers: sharing,
    // A finished test must not leave servers running for the default ten minutes.
    lingerMs: 300,
    ...extra,
  });
  client.limits = serverLimits;
  clients.push(client);
  await client.start();
  if (client.pid !== null) pids.add(client.pid);
  return client;
}

async function restart(client: LspClient): Promise<void> {
  await client.restart();
  if (client.pid !== null) pids.add(client.pid);
}

const ping = (client: LspClient) => client.sendRequest("lifecycle/status", {});

function alive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const liveServers = () => [...pids].filter(alive).length;

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a server stops when its workspace disappears even while a session is attached", async () => {
  const { session, project } = await machine();
  const root = await project();
  const client = await start(root, session(), limits());
  const pid = client.pid;
  expect(alive(pid)).toBe(true);

  await rm(root, { recursive: true });

  await until(() => !alive(pid));
}, 12_000);

test("two sessions never run more servers than the maximum; the least recently used idle one makes room", async () => {
  const { session, project } = await machine();
  const [first, second] = [session(), session()];
  const a = await start(await project(), first, limits());
  const b = await start(await project(), second, limits());
  await ping(a);
  await sleep(50);
  await ping(b);
  expect(liveServers()).toBe(2);

  const c = await start(await project(), first, limits());

  await until(() => !alive(a.pid));
  expect(alive(b.pid)).toBe(true);
  expect(alive(c.pid)).toBe(true);
  expect(liveServers()).toBe(2);

  // The stopped server's session reconnects with its next request, which now stops the oldest.
  await until(() => !a.ready);
  await restart(a);
  await ping(a);
  await until(() => !alive(b.pid));
  expect(alive(c.pid)).toBe(true);
  expect(liveServers()).toBe(2);
});

test("sessions that share a project share a server and use one slot", async () => {
  const { session, project } = await machine();
  const root = await project();
  const a = await start(root, session(), limits({ maxInstances: 1 }));
  const b = await start(root, session(), limits({ maxInstances: 1 }));
  expect(b.pid).toBe(a.pid);
  expect(liveServers()).toBe(1);
});

test("a request waits while every server is busy and then takes the slot of the one that frees up", async () => {
  const { session, project } = await machine();
  const a = await start(await project(), session(), limits({ maxInstances: 1 }));
  const busy = a.sendRequest("lifecycle/slow", { ms: 800 });

  const b = await start(await project(), session(), limits({ maxInstances: 1 }));

  await busy;
  expect(takeServerNotices()).not.toHaveLength(0);
  await until(() => !alive(a.pid));
  expect(alive(b.pid)).toBe(true);
  expect(liveServers()).toBe(1);
});

test("a request fails with a clear message when every server stays busy past its deadline", async () => {
  const { session, project } = await machine();
  const busyRoot = await project();
  const a = await start(busyRoot, session(), limits({ maxInstances: 1 }));
  const busy = a.sendRequest("lifecycle/slow", { ms: 3000 });

  const waiting = start(await project(), session(), limits({ maxInstances: 1, waitMs: 400 }));

  await expect(waiting).rejects.toBeInstanceOf(SharedServerLimitError);
  // The error names the busy project.
  await expect(waiting).rejects.toThrow(path.basename(busyRoot));
  // The busy server was left alone and no second server ran.
  await busy;
  expect(alive(a.pid)).toBe(true);
  expect(liveServers()).toBe(1);
});

test("an attach that may not wait is refused at once, naming the setting and the holder", async () => {
  const { session, project } = await machine();
  const usedRoot = await project();
  const max = { maxInstances: 1, setting: "lsp.fixture.max-instances" };
  const a = await start(usedRoot, session(), limits(max));
  await ping(a);
  const wantedRoot = await project();
  // A server used a moment ago is spared, although no request is using it.
  const atOnce = start(wantedRoot, session(), limits({ ...max, waitMs: 0, evictIdleMs: 60_000 }));

  await expect(atOnce).rejects.toBeInstanceOf(SharedServerLimitError);
  await expect(atOnce).rejects.toThrow(path.basename(usedRoot));
  await expect(atOnce).rejects.toThrow("lsp.fixture.max-instances");
  expect(alive(a.pid)).toBe(true);
  expect(liveServers()).toBe(1);

  // An attach without that condition takes the slot.
  const b = await start(wantedRoot, session(), limits(max));
  await until(() => !alive(a.pid));
  expect(alive(b.pid)).toBe(true);
});

test("an attach that may not wait is answered while another attach to the same server waits", async () => {
  const { session, project } = await machine();
  const a = await start(await project(), session(), limits({ maxInstances: 1 }));
  const busy = a.sendRequest("lifecycle/slow", { ms: 1500 });
  const wantedRoot = await project();
  const waiting = start(wantedRoot, session(), limits({ maxInstances: 1 }));
  await sleep(300);
  let freed = false;
  void busy.then(() => (freed = true));

  await expect(
    start(wantedRoot, session(), limits({ maxInstances: 1, waitMs: 0 })),
  ).rejects.toBeInstanceOf(SharedServerLimitError);

  expect(freed).toBe(false);
  await busy;
  await waiting;
});

test("under memory pressure a server inside its in-use time stays", async () => {
  const { session, project } = await machine();
  const scarce = { lowAvailableBytes: Number.MAX_SAFE_INTEGER, maxInstances: 0 };
  const kept = await start(
    await project(),
    session(),
    limits({ ...scarce, pressureIdleMs: 60_000 }),
  );
  await ping(kept);
  const yielding = await start(
    await project(),
    session(),
    limits({ ...scarce, pressureIdleMs: 300 }),
  );
  await ping(yielding);

  await until(() => !alive(yielding.pid));
  expect(alive(kept.pid)).toBe(true);
});

test("a server above the memory limit is stopped, and the next request starts it again and says so", async () => {
  const { session, project } = await machine();
  const a = await start(await project(), session(), limits({ restartRssBytes: 150 * 1024 ** 2 }));
  const first = a.pid;
  takeServerNotices();

  // The host can stop the server before the reply arrives.
  await a.sendRequest("lifecycle/allocate", { megabytes: 250 }).catch(() => undefined);

  await until(() => !alive(first));
  await until(() => !a.ready);
  await restart(a);
  expect(a.pid).not.toBe(first);
  expect(takeServerNotices()).not.toHaveLength(0);
});

test("under memory pressure idle servers stop least recently used first, and busy ones stay", async () => {
  const { session, project } = await machine();
  const pressure = limits({
    maxInstances: 0,
    lowAvailableBytes: Number.MAX_SAFE_INTEGER,
    pressureIdleMs: 0,
  });
  // The busy and the oldest server watch memory; the newest does not, so one stop can be observed.
  const watching = { ...pressure, monitorMs: 100 };
  const sleeping = { ...pressure, monitorMs: 60_000 };
  const busy = await start(await project(), session(), watching);
  const working = busy.sendRequest("lifecycle/slow", { ms: 2500 });
  const oldest = await start(await project(), session(), watching);
  const newest = await start(await project(), session(), sleeping);

  await until(() => !alive(oldest.pid));
  await sleep(500);
  expect(alive(newest.pid)).toBe(true);
  expect(alive(busy.pid)).toBe(true);
  await working;
});

test.runIf(process.platform === "linux" && os.release().toLowerCase().includes("microsoft"))(
  "an idle shared server yields when Windows is low, even while Linux has memory",
  async () => {
    const { session, project } = await machine();
    const root = await project();
    const sample = path.join(root, "windows-memory.json");
    const previous = process.env.PI_WINDOWS_MEMORY_FILE;
    process.env.PI_WINDOWS_MEMORY_FILE = sample;
    let client: LspClient;
    try {
      client = await start(
        root,
        session(),
        limits({
          maxInstances: 0,
          lowAvailableBytes: 1024 * 1024,
          pressureIdleMs: 0,
        }),
      );
    } finally {
      if (previous === undefined) delete process.env.PI_WINDOWS_MEMORY_FILE;
      else process.env.PI_WINDOWS_MEMORY_FILE = previous;
    }
    const pid = client.pid;
    await sleep(350);
    expect(alive(pid)).toBe(true);
    await writeFile(
      sample,
      JSON.stringify({ timestamp_ms: Date.now() - 30_000, available_bytes: 0 }),
    );
    await sleep(350);
    expect(alive(pid)).toBe(true);
    await writeFile(sample, JSON.stringify({ timestamp_ms: Date.now(), available_bytes: 0 }));
    await until(() => !alive(pid), 2_000);
  },
);

test("a limit of 0 means no limit", async () => {
  const { session, project } = await machine();
  await start(await project(), session(), limits({ maxInstances: 0 }));
  await start(await project(), session(), limits({ maxInstances: 0 }));
  await start(await project(), session(), limits({ maxInstances: 0 }));
  expect(liveServers()).toBe(3);
});

test("a server released by its session stops after the session and linger times together", async () => {
  const { session, project } = await machine();
  let released = Date.now();
  const holder: { client?: LspClient } = {};
  const client = await start(await project(), session(), limits(), {
    idleTimeoutMs: 200,
    lingerMs: 300,
    onIdle: () => {
      released = Date.now();
      void holder.client?.shutdown();
    },
  });
  holder.client = client;
  // The client forgets the process once its session releases it.
  const pid = client.pid;
  const started = Date.now();
  client.touch();
  await ping(client);
  expect(alive(pid)).toBe(true);

  await until(() => !alive(pid));

  expect(released - started).toBeGreaterThanOrEqual(150);
  expect(Date.now() - started).toBeLessThan(200 + 300 + 2500);
});
