import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { RestartAll } from "#herdr/restart-all.ts";

test("defers a restart until the turn and background work have finished", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "restart-test-"));
  const events = new EventEmitter();
  let busy = true;
  let work = true;
  const calls: unknown[] = [];
  events.on(
    "agent:pending-work",
    (request: {
      add: (item: { kind: string; summary?: string; paneHandoff?: string }) => void;
    }) => {
      if (work)
        request.add({ kind: "helper", summary: "fixture", paneHandoff: "restore-from-session" });
    },
  );
  events.on(
    "teleport:restart-api",
    (request: {
      provide: (api: { version: number; restart: (input: unknown) => Promise<void> }) => void;
    }) =>
      request.provide({ version: 1, restart: async (input: unknown) => void calls.push(input) }),
  );
  const scheduler = new RestartAll(
    { events },
    { isIdle: () => !busy, ui: { notify: () => {} } },
    root,
  );
  try {
    let reply: unknown;
    await scheduler.request((value) => (reply = value));
    expect(reply).toMatchObject({ status: "pending" });
    busy = false;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(calls).toHaveLength(0);
    work = false;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ discardResult: true });
  } finally {
    scheduler.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 5000);

test("cleans up an unobserved result if a scheduled restart fails", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "restart-test-"));
  const events = new EventEmitter();
  let busy = true;
  let failureReported!: () => void;
  const reported = new Promise<void>((resolve) => {
    failureReported = resolve;
  });
  events.on("teleport:restart-api", (request: { provide: (api: unknown) => void }) => {
    request.provide({
      version: 1,
      restart: async () => {
        throw new Error("fixture failure");
      },
    });
  });
  const scheduler = new RestartAll(
    { events },
    { isIdle: () => !busy, ui: { notify: () => failureReported() } },
    root,
  );
  try {
    await scheduler.request(() => {});
    busy = false;
    await reported;
    expect(await readdir(root)).toEqual([]);
  } finally {
    scheduler.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 3000);
test("restarts with a restorable task binding but waits for non-restorable bindings", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "restart-test-"));
  const events = new EventEmitter();
  let restorable = false;
  let calls = 0;
  events.on("agent:pending-work", (request: { add: (item: unknown) => void }) => {
    request.add({
      kind: "task",
      summary: "fixture task",
      ...(restorable ? { paneHandoff: "restore-from-session" } : {}),
    });
  });
  events.on("teleport:restart-api", (request: { provide: (api: unknown) => void }) => {
    request.provide({ version: 1, restart: async () => void calls++ });
  });
  const scheduler = new RestartAll(
    { events },
    { isIdle: () => true, ui: { notify: () => {} } },
    root,
  );
  try {
    let reply: unknown;
    await scheduler.request((value) => (reply = value));
    expect(reply).toMatchObject({ status: "pending" });
    expect(calls).toBe(0);
    restorable = true;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(calls).toBe(1);
  } finally {
    scheduler.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 3000);

test("defers while an extension prompt is open", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "restart-test-"));
  const events = new EventEmitter();
  let calls = 0;
  events.on(
    "teleport:restart-api",
    (request: { provide: (api: { version: number; restart: () => Promise<void> }) => void }) =>
      request.provide({ version: 1, restart: async () => void calls++ }),
  );
  const scheduler = new RestartAll(
    { events },
    { isIdle: () => true, ui: { notify: () => {} } },
    root,
  );
  try {
    scheduler.promptStarted();
    let status = "";
    await scheduler.request((reply) => {
      status = reply.status;
    });
    expect(status).toBe("pending");
    expect(calls).toBe(0);
    scheduler.promptEnded();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(calls).toBe(1);
  } finally {
    scheduler.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 3000);

test("retains a pending restart across an extension reload", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "restart-test-"));
  const events = new EventEmitter();
  const shared = { queued: false };
  let busy = true;
  let calls = 0;
  events.on(
    "teleport:restart-api",
    (request: { provide: (api: { version: number; restart: () => Promise<void> }) => void }) =>
      request.provide({ version: 1, restart: async () => void calls++ }),
  );
  const context = { isIdle: () => !busy, ui: { notify: () => {} } };
  const first = new RestartAll({ events }, context, root, shared);
  let second: RestartAll | undefined;
  try {
    await first.request(() => {});
    first.dispose();
    second = new RestartAll({ events }, context, root, shared);
    busy = false;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(calls).toBe(1);
  } finally {
    first.dispose();
    second?.dispose();
    await rm(root, { recursive: true, force: true });
  }
}, 3000);

test("reports a pending race without interrupting new work", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "restart-test-"));
  const events = new EventEmitter();
  let busy = false;
  let calls = 0;
  events.on(
    "teleport:restart-api",
    (request: { provide: (api: { version: number; restart: () => Promise<void> }) => void }) =>
      request.provide({ version: 1, restart: async () => void calls++ }),
  );
  const scheduler = new RestartAll(
    { events },
    { isIdle: () => !busy, ui: { notify: () => {} } },
    root,
  );
  try {
    let file = "";
    await scheduler.request((result, sent) => {
      if (result.status !== "starting") throw new Error("expected starting");
      file = result.resultFile;
      busy = true;
      sent?.();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ ok: false, pending: true });
    expect(calls).toBe(0);
  } finally {
    scheduler.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
