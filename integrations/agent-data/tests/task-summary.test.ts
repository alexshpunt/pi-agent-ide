import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { TaskState } from "#agent-data/task-state/service.ts";
import { TaskSummary } from "#agent-data/task-binding/summary.ts";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});

test("the panel follows the bound task, retains saved state and rejects stale controls", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "task-summary-"));
  folders.push(folder);
  const providers = createLocalProviders({ folder, taskPrefix: "TEST" });
  const a = (await providers.tasks.create({ title: "First", status: "In Progress" })).task;
  const b = (await providers.tasks.create({ title: "Second" })).task;
  await providers.state.writeSection(a.id, "state", "Current: Working\n\nSteps\n[ ] Verify", {
    expectedVersion: 0,
    author: "test",
  });
  await providers.milestones.append(a.id, { body: "Prepared", author: "test" });
  const state = new TaskState(
    async () => ({ key: folder, ...providers }),
    () => "test",
  );
  const messages: {
    phase: string;
    incarnation: number;
    taskId: string | null;
    summary: {
      title: string | null;
      state: { text: string; steps: { text: string }[] } | null;
      milestones: { text: string }[];
    } | null;
  }[] = [];
  const context = {
    mode: "rpc",
    cwd: folder,
    sessionManager: { getSessionId: () => "session" },
    ui: {
      setStatus: (_key: string, value: string) => {
        messages.push(JSON.parse(value) as (typeof messages)[number]);
      },
    },
  };
  const panel = new TaskSummary(state);
  try {
    panel.bind(context, a.id);
    await vi.waitFor(() => expect(messages.at(-1)?.summary?.title).toBe("First"));
    const first = messages.at(-1)?.incarnation ?? -1;
    panel.command("open", "session", first);
    await vi.waitFor(() => expect(messages.at(-1)?.summary?.state?.steps[0]?.text).toBe("Verify"));
    expect(messages.at(-1)?.summary?.milestones[0]?.text).toBe("Prepared");
    panel.bind(context, b.id);
    await vi.waitFor(() => expect(messages.at(-1)?.phase).toBe("ready"));
    expect(messages.at(-1)?.summary?.state).toBeNull();
    panel.bind(context, a.id);
    await vi.waitFor(() => expect(messages.at(-1)?.phase).toBe("ready"));
    const current = messages.at(-1)?.incarnation ?? -1;
    expect(current).toBeGreaterThan(first);
    panel.command("close", "session", first);
    await providers.state.writeSection(a.id, "state", "Current: Updated", {
      expectedVersion: 1,
      author: "test",
    });
    panel.changed(a.id);
    await vi.waitFor(() => expect(messages.at(-1)?.summary?.state?.text).toBe("Current: Updated"));
    panel.bind(context, undefined);
    expect(messages.at(-1)).toMatchObject({ phase: "unbound", taskId: null, summary: null });
  } finally {
    panel.stop();
  }
});
test("a previous binding cannot publish after it has been replaced", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "task-summary-stale-"));
  folders.push(folder);
  const providers = createLocalProviders({ folder, taskPrefix: "TEST" });
  const a = (await providers.tasks.create({ title: "Old" })).task;
  const b = (await providers.tasks.create({ title: "New" })).task;
  const state = new TaskState(
    async () => ({ key: folder, ...providers }),
    () => "test",
  );
  const original = state.summaryMemory.bind(state);
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let finished: (() => void) | undefined;
  const oldFinished = new Promise<void>((resolve) => {
    finished = resolve;
  });
  vi.spyOn(state, "summaryMemory").mockImplementation(async (call, id) => {
    if (id === a.id) {
      entered?.();
      await gate;
      const result = await original(call, id);
      finished?.();
      return result;
    }
    return original(call, id);
  });
  const messages: {
    taskId: string | null;
    phase: string;
    summary: { title: string | null } | null;
  }[] = [];
  const context = {
    mode: "rpc",
    cwd: folder,
    sessionManager: { getSessionId: () => "session" },
    ui: {
      setStatus: (_key: string, value: string) => {
        messages.push(JSON.parse(value) as (typeof messages)[number]);
      },
    },
  };
  const panel = new TaskSummary(state);
  try {
    panel.bind(context, a.id);
    panel.command("open", "session", 1);
    await started;
    panel.bind(context, b.id);
    await vi.waitFor(() =>
      expect(messages.at(-1)).toMatchObject({
        taskId: b.id,
        phase: "ready",
        summary: { title: "New" },
      }),
    );
    const count = messages.length;
    release?.();
    await oldFinished;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(messages).toHaveLength(count);
  } finally {
    release?.();
    panel.stop();
  }
});
test("refresh notifications during an in-flight read are not lost and failures expose only safe codes", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "task-summary-refresh-"));
  folders.push(folder);
  const providers = createLocalProviders({ folder, taskPrefix: "TEST" });
  const { task } = await providers.tasks.create({ title: "Refresh" });
  const state = new TaskState(
    async () => ({ key: folder, ...providers }),
    () => "test",
  );
  const original = state.summaryMemory.bind(state);
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  let markSnapshot: (() => void) | undefined;
  const snapshotReady = new Promise<void>((resolve) => {
    markSnapshot = resolve;
  });
  vi.spyOn(state, "summaryMemory").mockImplementation(async (...args) => {
    reads++;
    if (reads === 1) {
      const snapshot = await original(...args);
      markSnapshot?.();
      await gate;
      return snapshot;
    }
    return original(...args);
  });
  const messages: {
    phase: string;
    incarnation: number;
    summary: { state: { text: string } | null } | null;
    error: { code: string } | null;
  }[] = [];
  const context = {
    mode: "rpc",
    cwd: folder,
    sessionManager: { getSessionId: () => "session" },
    ui: {
      setStatus: (_key: string, value: string) => {
        messages.push(JSON.parse(value) as (typeof messages)[number]);
      },
    },
  };
  const panel = new TaskSummary(state);
  try {
    panel.bind(context, task.id);
    panel.command("open", "session", messages.at(-1)?.incarnation ?? -1);
    await snapshotReady;
    expect(reads).toBe(1);
    await providers.state.writeSection(task.id, "state", "Current: New", {
      expectedVersion: 0,
      author: "test",
    });
    panel.changed(task.id);
    release?.();
    await vi.waitFor(() => expect(messages.at(-1)?.summary?.state?.text).toBe("Current: New"));
    expect(reads).toBeGreaterThanOrEqual(2);
    vi.spyOn(state, "summaryMemory").mockRejectedValue(new Error("private provider detail"));
    panel.command("retry", "session", messages.at(-1)?.incarnation ?? -1);
    await vi.waitFor(() => expect(messages.at(-1)?.phase).toBe("error"));
    expect(messages.at(-1)?.error?.code).toBe("TASK_MEMORY_FAILED");
    expect(JSON.stringify(messages.at(-1))).not.toContain("private provider detail");
  } finally {
    release?.();
    panel.stop();
  }
});
test("open-panel polling reads task memory without polling the task card", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "task-summary-poll-"));
  folders.push(folder);
  const providers = createLocalProviders({ folder, taskPrefix: "TEST" });
  const { task } = await providers.tasks.create({ title: "Polling" });
  const state = new TaskState(
    async () => ({ key: folder, ...providers }),
    () => "test",
  );
  const card = vi.spyOn(state, "findCard");
  const memory = vi.spyOn(state, "summaryMemory");
  const snapshots: string[] = [];
  const context = {
    mode: "rpc",
    cwd: folder,
    sessionManager: { getSessionId: () => "session" },
    ui: {
      setStatus: (_key: string, value: string) => {
        snapshots.push(value);
      },
    },
  };
  const panel = new TaskSummary(state);
  try {
    vi.useFakeTimers();
    panel.bind(context, task.id);
    panel.command("open", "session", 1);
    await vi.waitFor(() =>
      expect(snapshots.some((value) => value.includes('"phase":"ready"'))).toBe(true),
    );
    card.mockClear();
    memory.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(memory).toHaveBeenCalled();
    expect(card).not.toHaveBeenCalled();
  } finally {
    panel.stop();
    vi.useRealTimers();
  }
});
test("closed metadata completes, and memory survives a failed or absent card provider", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "task-summary-card-"));
  folders.push(folder);
  const providers = createLocalProviders({ folder, taskPrefix: "TEST" });
  const { task } = await providers.tasks.create({ title: "Card" });
  await providers.state.writeSection(task.id, "state", "Current: Available", {
    expectedVersion: 0,
    author: "test",
  });
  const state = new TaskState(
    async () => ({ key: folder, ...providers }),
    () => "test",
  );
  const card = vi.spyOn(state, "findCard");
  const snapshots: {
    phase: string;
    summary: { title: string | null; state: { text: string; savedAt: string } | null } | null;
  }[] = [];
  const context = {
    mode: "rpc",
    cwd: folder,
    sessionManager: { getSessionId: () => "session" },
    ui: {
      setStatus: (_key: string, value: string) => {
        snapshots.push(JSON.parse(value) as (typeof snapshots)[number]);
      },
    },
  };
  const panel = new TaskSummary(state);
  try {
    panel.bind(context, task.id);
    await vi.waitFor(() =>
      expect(snapshots.at(-1)).toMatchObject({
        phase: "ready",
        summary: { title: "Card", state: null },
      }),
    );
    card.mockRejectedValue(new Error("card unavailable"));
    panel.command("open", "session", 1);
    await vi.waitFor(() =>
      expect(snapshots.at(-1)).toMatchObject({
        phase: "error",
        summary: { title: "Card", state: { text: "Current: Available" } },
      }),
    );
    expect(snapshots.at(-1)?.summary?.state?.savedAt).toBeTruthy();
    card.mockResolvedValue(undefined);
    panel.command("retry", "session", 1);
    await vi.waitFor(() =>
      expect(snapshots.at(-1)).toMatchObject({
        phase: "ready",
        summary: { state: { text: "Current: Available" } },
      }),
    );
  } finally {
    panel.stop();
  }
});
test("large saved state produces a bounded snapshot and signals truncation", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "task-summary-size-"));
  folders.push(folder);
  const providers = createLocalProviders({ folder, taskPrefix: "TEST" });
  const { task } = await providers.tasks.create({ title: "Large" });
  const body = `Current: Working\n\nSteps\n${Array.from({ length: 30 }, () => `[ ] ${"💡".repeat(250)}`).join("\n")}`;
  await providers.state.writeSection(task.id, "state", body, {
    expectedVersion: 0,
    author: "test",
  });
  const state = new TaskState(
    async () => ({ key: folder, ...providers }),
    () => "test",
  );
  const snapshots: string[] = [];
  const context = {
    mode: "rpc",
    cwd: folder,
    sessionManager: { getSessionId: () => "session" },
    ui: {
      setStatus: (_key: string, value: string) => {
        snapshots.push(value);
      },
    },
  };
  const panel = new TaskSummary(state);
  try {
    panel.bind(context, task.id);
    panel.command("open", "session", 1);
    await vi.waitFor(() =>
      expect(snapshots.some((value) => value.includes('"phase":"ready"'))).toBe(true),
    );
    const output = snapshots.at(-1) ?? "";
    const payload = JSON.parse(output) as {
      summary: { state: { truncated: boolean; text: string } };
    };
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(16 * 1024);
    expect(payload.summary.state.truncated).toBe(true);
    expect(payload.summary.state.text).toContain("Current: Working");
  } finally {
    panel.stop();
  }
});
