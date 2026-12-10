import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { temporaryFolder } from "#agent-data-tests/support.ts";
import { AgentDataError } from "#agent-data/errors.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import type { Task } from "#agent-data/providers.ts";
import { BINDING_ENTRY } from "#agent-data/task-binding/binding.ts";
import { registerTaskBinding } from "#agent-data/task-binding/extension.ts";
import {
  BoundTaskPending,
  isClosedStatus,
  type PendingTask,
} from "#agent-data/task-binding/pending.ts";
import { TaskState } from "#agent-data/task-state/service.ts";

beforeEach(() => vi.stubEnv("HC_TERMINAL_ID", ""));
afterEach(() => vi.unstubAllEnvs());
function card(status: string): Task {
  return {
    id: "APP-1",
    title: "T",
    status,
    description: "",
    labels: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    version: 1,
  };
}

/** A tracker over a card the test controls, with a clock the test moves. */
function tracker(read: () => Promise<Task | undefined>) {
  const clock = { now: 1_000 };
  const pending = new BoundTaskPending(read, () => clock.now);
  return { pending, clock };
}

describe("isClosedStatus", () => {
  it("decides by the status category when the provider gives one", () => {
    // A team's own names for closed states: the category says they are closed.
    expect(isClosedStatus("Shipped", "completed")).toBe(true);
    expect(isClosedStatus("Won't fix", "canceled")).toBe(true);
    expect(isClosedStatus("Duplicate", "duplicate")).toBe(true);
    expect(isClosedStatus("Blocked", "canceled")).toBe(true);
    // The category wins over a misleading name, and every open category stays open.
    expect(isClosedStatus("Done", "started")).toBe(false);
    for (const type of ["triage", "backlog", "unstarted", "started"] as const)
      expect(isClosedStatus("Anything", type)).toBe(false);
  });

  it("falls back to the names Done, Canceled and Duplicate without a category", () => {
    for (const status of ["Done", "done", " Canceled ", "Cancelled", "Duplicate", "Completed"])
      expect(isClosedStatus(status)).toBe(true);
    for (const status of ["Backlog", "Todo", "In Progress", "In Review", "Shipped", ""])
      expect(isClosedStatus(status)).toBe(false);
  });
});

describe("BoundTaskPending", () => {
  it("drops the item for a custom-named completed state and for Duplicate", async () => {
    for (const [status, statusType] of [
      ["Shipped", "completed"],
      ["Duplicate", "duplicate"],
      ["Won't fix", "canceled"],
    ] as const) {
      const current = { ...card("In Progress"), status, statusType };
      const { pending } = tracker(async () => current);
      pending.bind("APP-1", "/p", { observed: { kind: "status", status: "In Progress" } });
      expect(pending.snapshot()).toHaveLength(1);
      await pending.refresh();
      expect(pending.snapshot(), status).toEqual([]);
    }
  });

  it("keeps a custom-named open state pending", async () => {
    const { pending } = tracker(async () => ({
      ...card("Shipping soon"),
      statusType: "started" as const,
    }));
    pending.bind("APP-1", "/p");
    await pending.refresh();
    expect(pending.snapshot()).toMatchObject([{ state: "Shipping soon" }]);
  });
  it("reports one informational task item while the task is open", () => {
    const { pending } = tracker(async () => card("In Progress"));
    pending.bind("APP-1", "/p", { startedAt: 42, observed: { kind: "status", status: "Todo" } });
    expect(pending.snapshot()).toEqual([
      {
        kind: "task",
        summary: expect.stringContaining("APP-1") as string,
        state: "Todo",
        wakes: false,
        startedAt: 42,
      },
    ]);
    expect(pending.snapshot()[0]?.summary).toContain("Todo");
  });

  it.each(["Backlog", "Todo", "In Progress", "In Review"])("counts %s as open", (status) => {
    const { pending } = tracker(async () => card(status));
    pending.bind("APP-1", "/p", { observed: { kind: "status", status } });
    expect(pending.snapshot()).toHaveLength(1);
  });

  it.each(["Done", "Canceled"])("drops the item once the task is %s", async (status) => {
    let current = card("In Progress");
    const { pending, clock } = tracker(async () => current);
    pending.bind("APP-1", "/p", { observed: { kind: "status", status: "In Progress" } });
    expect(pending.snapshot()).toHaveLength(1);
    current = card(status);
    await pending.refresh();
    expect(pending.snapshot()).toEqual([]);
    // A reopened task is open work again.
    current = card("In Review");
    clock.now += 60_000;
    await pending.refresh();
    expect(pending.snapshot()).toHaveLength(1);
  });

  it("keeps the binding time across a refresh and a rebind of the same task", async () => {
    const { pending } = tracker(async () => card("Todo"));
    pending.bind("APP-1", "/p", { startedAt: 7 });
    await pending.refresh();
    pending.bind("APP-1", "/p", { startedAt: 99 });
    expect(pending.snapshot()[0]?.startedAt).toBe(7);
    pending.bind("APP-2", "/p", { startedAt: 99 });
    expect(pending.snapshot()[0]?.startedAt).toBe(99);
  });

  it("publishes nothing when unbound, or after the binding is cleared or switched away", async () => {
    const { pending } = tracker(async () => card("Todo"));
    expect(pending.snapshot()).toEqual([]);
    pending.bind("APP-1", "/p", { observed: { kind: "status", status: "Todo" } });
    expect(pending.snapshot()).toHaveLength(1);
    pending.bind(undefined, "/p");
    expect(pending.snapshot()).toEqual([]);
    await pending.refresh();
    expect(pending.snapshot()).toEqual([]);
  });

  it("discards a read that finishes after the binding changed", async () => {
    let release: (value: Task) => void = () => {};
    const { pending } = tracker(
      () =>
        new Promise<Task>((resolve) => {
          release = resolve;
        }),
    );
    pending.bind("APP-1", "/p");
    const read = pending.refresh();
    pending.bind(undefined, "/p");
    release(card("Done"));
    await read;
    pending.bind("APP-1", "/p");
    expect(pending.snapshot()[0]?.state).toBe("unknown");
  });

  it("reads the new binding even while the old binding's read is in flight", async () => {
    let release: (value: Task) => void = () => {};
    const pending = new BoundTaskPending((identifier) =>
      identifier === "APP-1"
        ? new Promise<Task>((resolve) => {
            release = resolve;
          })
        : Promise.resolve(card("Done")),
    );
    pending.bind("APP-1", "/p");
    const oldRead = pending.refresh();
    pending.bind("APP-2", "/p");
    await pending.refresh();
    expect(pending.snapshot()).toEqual([]);
    release(card("In Progress"));
    await oldRead;
    expect(pending.snapshot()).toEqual([]);
  });

  it("reports an unreadable status as pending, not as free", async () => {
    const { pending } = tracker(() =>
      Promise.reject(new AgentDataError("AGENT_DATA_UNAVAILABLE", "down")),
    );
    pending.bind("APP-1", "/p", { startedAt: 5 });
    // Before the first read and after a failed one, the task counts as open.
    expect(pending.snapshot()).toMatchObject([{ kind: "task", state: "unknown", wakes: false }]);
    await pending.refresh();
    expect(pending.snapshot()).toMatchObject([{ kind: "task", state: "unknown", startedAt: 5 }]);
  });

  it("counts the task as pending again when a read after Done fails", async () => {
    let fail = false;
    const { pending, clock } = tracker(async () => {
      if (fail) throw new Error("down");
      return card("Done");
    });
    pending.bind("APP-1", "/p");
    await pending.refresh();
    expect(pending.snapshot()).toEqual([]);
    fail = true;
    clock.now += 60_000;
    await pending.refresh();
    expect(pending.snapshot()).toHaveLength(1);
  });

  it("publishes nothing for a project that serves no task provider", async () => {
    const { pending } = tracker(async () => undefined);
    pending.bind("APP-1", "/p");
    await pending.refresh();
    expect(pending.snapshot()).toEqual([]);
    pending.bind("APP-2", "/p", { observed: { kind: "no-provider" } });
    expect(pending.snapshot()).toEqual([]);
  });

  it("never reads the provider while collecting stale snapshots", async () => {
    let reads = 0;
    const { pending, clock } = tracker(async () => {
      reads++;
      return card("In Progress");
    });
    pending.bind("APP-1", "/p", { observed: { kind: "status", status: "In Progress" } });
    for (let i = 0; i < 10_800; i++) {
      clock.now += 1_000;
      expect(pending.snapshot()).toHaveLength(1);
      await Promise.resolve();
    }
    expect(reads).toBe(0);
    await pending.refresh();
    expect(reads).toBe(1);
    expect(pending.snapshot()).toHaveLength(1);
  });
});

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0)) await dispose();
});

/** The binding extension on the real event bus, with the parts of the API it calls. */
function extensionHost() {
  const events = createEventBus();
  const handlers = new Map<string, ((event: unknown, context: unknown) => unknown)[]>();
  const branch: { type: string; customType: string; data: unknown; timestamp?: string }[] = [];
  let sessionFile: string | undefined;
  let tool:
    | {
        execute: (
          id: string,
          params: Record<string, unknown>,
          signal: undefined,
          update: undefined,
          context: { cwd: string },
        ) => Promise<unknown>;
      }
    | undefined;
  const host: unknown = {
    events,
    on: (name: string, handler: (event: unknown, context: unknown) => unknown) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    appendEntry: (customType: string, data: unknown) =>
      branch.push({ type: "custom", customType, data }),
    sendMessage: () => {},
    registerTool: (definition: typeof tool) => {
      tool = definition;
    },
  };
  // oxlint-disable-next-line anti-slop/no-widen-then-assert -- the fake implements only what the binding calls
  const pi = host as ExtensionAPI;
  const context = {
    cwd: "/project",
    isIdle: () => true,
    sessionManager: {
      getBranch: () => branch,
      getSessionFile: () => sessionFile,
      getSessionId: () => "test-session",
    },
  };
  return {
    pi,
    branch,
    events,
    setSessionFile: (file: string) => {
      sessionFile = file;
    },
    context,
    emit: async (name: string, event: unknown = {}) => {
      for (const handler of handlers.get(name) ?? []) await handler(event, context);
    },
    run: (params: Record<string, unknown>) =>
      tool?.execute("call", params, undefined, undefined, context),
    /** What a consumer of `agent:pending-work` collects now. */
    collect(): PendingTask[] {
      const items: PendingTask[] = [];
      events.emit("agent:pending-work", {
        version: 1,
        add: (item: PendingTask) => items.push(item),
      });
      return items;
    },
  };
}

async function localState(withTasks = true) {
  const { folder, dispose } = await temporaryFolder("task-binding-pending");
  disposers.push(dispose);
  const local = createLocalProviders({ folder, taskPrefix: "APP" });
  const state = new TaskState(
    () =>
      Promise.resolve({
        key: "local",
        state: local.state,
        milestones: local.milestones,
        ...(withTasks ? { tasks: local.tasks } : {}),
      }),
    () => "host/session",
  );
  return { local, state, folder };
}

describe("the binding extension as a pending-work publisher", () => {
  it("reads on bind, restore and settle, not idle polls", async () => {
    const { local, state } = await localState();
    const { task } = await local.tasks.create({ title: "Open", status: "In Progress" });
    const reads = vi.spyOn(local.tasks, "get");
    const host = extensionHost();
    registerTaskBinding(host.pi, state);
    await host.emit("session_start");
    await host.run({ action: "bind", task: task.id });
    expect(reads).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 100; i++) host.collect();
    expect(reads).toHaveBeenCalledTimes(1);
    await host.emit("session_tree");
    await host.emit("agent_before_settle");
    expect(reads).toHaveBeenCalledTimes(2);
    await host.emit("agent_before_settle");
    expect(reads).toHaveBeenCalledTimes(3);
    await host.emit("session_shutdown");
    await host.emit("session_start");
    await host.emit("agent_before_settle");
    expect(reads).toHaveBeenCalledTimes(4);
  });
  it.each(["session_start", "session_tree"])(
    "does not wait for a slow status read on %s",
    async (event) => {
      const { state } = await localState();
      const read = vi.spyOn(state, "findCard").mockImplementation(() => new Promise(() => {}));
      const host = extensionHost();
      host.branch.push({ type: "custom", customType: BINDING_ENTRY, data: { task: "APP-1" } });
      registerTaskBinding(host.pi, state);
      vi.useFakeTimers();
      try {
        let finished = false;
        const restoring = host.emit(event).then(() => {
          finished = true;
        });
        await vi.advanceTimersByTimeAsync(1);
        expect(read).toHaveBeenCalledTimes(1);
        expect(finished).toBe(true);
        await restoring;
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("keeps a saved open binding pending without blocking pane handoff", async () => {
    const { local, state, folder } = await localState();
    const { task } = await local.tasks.create({ title: "Open", status: "In Progress" });
    const host = extensionHost();
    const sessionFile = path.join(folder, "session.jsonl");
    host.setSessionFile(sessionFile);
    registerTaskBinding(host.pi, state);
    await host.emit("session_start");

    await host.run({ action: "bind", task: task.id });
    expect(host.collect()[0]).not.toHaveProperty("paneHandoff");

    await writeFile(sessionFile, host.branch.map((entry) => JSON.stringify(entry)).join("\n"));
    await host.emit("session_shutdown");
    await host.emit("session_start");
    await host.emit("agent_before_settle");
    expect(host.collect()).toMatchObject([
      { kind: "task", wakes: false, state: "In Progress", paneHandoff: "restore-from-session" },
    ]);
    expect(host.collect()[0]).not.toHaveProperty("endedAt");

    await host.run({ action: "bind", task: task.id });
    expect(host.collect()[0]).toHaveProperty("paneHandoff", "restore-from-session");
  });
  it("follows the task through bind, a status change, clear and a session switch", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { local, state } = await localState();
    const { task } = await local.tasks.create({ title: "Open", status: "In Progress" });
    const host = extensionHost();
    registerTaskBinding(host.pi, state);
    await host.emit("session_start");
    expect(host.collect()).toEqual([]);

    await host.run({ action: "bind", task: task.id });
    expect(host.collect()).toEqual([
      {
        kind: "task",
        summary: expect.stringContaining(task.id) as string,
        state: "In Progress",
        wakes: false,
        startedAt: expect.any(Number) as number,
      },
    ]);

    // The run ends after the agent closed the task: the status is read again before it settles.
    await local.tasks.update(task.id, { status: "Done" });
    now += 60_000;
    await host.emit("agent_before_settle");
    expect(host.collect()).toEqual([]);

    await local.tasks.update(task.id, { status: "In Review" });
    now += 60_000;
    await host.emit("agent_before_settle");
    expect(host.collect()).toHaveLength(1);

    await host.run({ action: "clear" });
    expect(host.collect()).toEqual([]);

    // A bound branch restores the item; switching to a branch without a binding removes it.
    host.branch.push({
      type: "custom",
      customType: BINDING_ENTRY,
      data: { task: task.id },
      timestamp: "2026-02-03T04:05:06.000Z",
    });
    await host.emit("session_tree");
    expect(host.collect()).toMatchObject([
      { kind: "task", startedAt: Date.parse("2026-02-03T04:05:06.000Z") },
    ]);
    host.branch.length = 0;
    await host.emit("session_tree");
    expect(host.collect()).toEqual([]);
  });

  it("reports a bound task whose provider is down as pending", async () => {
    const down = new TaskState(
      () => Promise.reject(new AgentDataError("AGENT_DATA_CONFIG_INVALID", "bad")),
      () => "host/session",
    );
    const host = extensionHost();
    registerTaskBinding(host.pi, down);
    await host.emit("session_start");
    await host.run({ action: "bind", task: "APP-1" });
    expect(host.collect()).toMatchObject([{ kind: "task", state: "unknown", wakes: false }]);
    await host.emit("agent_before_settle");
    expect(host.collect()).toMatchObject([{ kind: "task", state: "unknown" }]);
  });

  it("publishes nothing when the project serves no task provider", async () => {
    const { state } = await localState(false);
    const host = extensionHost();
    registerTaskBinding(host.pi, state);
    await host.emit("session_start");
    await host.run({ action: "bind", task: "APP-1" });
    expect(host.collect()).toEqual([]);
    await host.emit("agent_before_settle");
    expect(host.collect()).toEqual([]);
  });

  it("stops publishing when the session shuts down and resumes on the next start", async () => {
    const { local, state } = await localState();
    const { task } = await local.tasks.create({ title: "Open" });
    const host = extensionHost();
    registerTaskBinding(host.pi, state);
    await host.emit("session_start");
    await host.run({ action: "bind", task: task.id });
    expect(host.collect()).toHaveLength(1);
    await host.emit("session_shutdown");
    expect(host.collect()).toEqual([]);
    await host.emit("session_start");
    expect(host.collect()).toHaveLength(1);
  });
});
