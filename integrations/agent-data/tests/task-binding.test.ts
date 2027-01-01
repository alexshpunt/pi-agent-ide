import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => vi.stubEnv("HC_TERMINAL_ID", ""));
afterEach(() => vi.unstubAllEnvs());
import { temporaryFolder } from "#agent-data-tests/support.ts";
import { AgentDataError } from "#agent-data/errors.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import type { MilestoneProvider } from "#agent-data/providers.ts";
import {
  BINDING_ENTRY,
  CONTEXT_MESSAGE,
  restoreBinding,
} from "#agent-data/task-binding/binding.ts";
import { registerTaskBinding } from "#agent-data/task-binding/extension.ts";
import { parseTaskAddress, type SectionAddress } from "#agent-data/task-state/address.ts";
import { STATE_LIMIT, formatBoundContext } from "#agent-data/task-state/bound-context.ts";
import { TaskState } from "#agent-data/task-state/service.ts";

const call = { cwd: "/project", sessionManager: { getSessionId: () => "test-session" } };

function entry(task: unknown) {
  return { type: "custom", customType: BINDING_ENTRY, data: { task } };
}

describe("restoreBinding", () => {
  it("takes the last binding entry of the branch", () => {
    expect(restoreBinding([entry("app-1"), { type: "message" }, entry("LPT-2")])).toBe("LPT-2");
  });

  it("treats a cleared or invalid last entry as no binding", () => {
    expect(restoreBinding([entry("APP-1"), entry(null)])).toBeUndefined();
    expect(restoreBinding([entry("APP-1"), entry("not a task")])).toBeUndefined();
    expect(restoreBinding([{ type: "custom", customType: "other", data: { task: "APP-1" } }])).toBe(
      undefined,
    );
    expect(restoreBinding([])).toBeUndefined();
  });
});

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
});

async function setup(options: { milestones?: MilestoneProvider; withTasks?: boolean } = {}) {
  const { folder, dispose } = await temporaryFolder("task-binding");
  disposers.push(dispose);
  const local = createLocalProviders({ folder, taskPrefix: "APP" });
  const state = new TaskState(
    () =>
      Promise.resolve({
        key: "local",
        state: local.state,
        milestones: options.milestones ?? local.milestones,
        ...(options.withTasks === false ? {} : { tasks: local.tasks }),
      }),
    () => "host/session",
  );
  return { local, state };
}

const stateAddress = (id: string) => parseTaskAddress(`task://${id}/state`) as SectionAddress;

describe("TaskState.boundContext", () => {
  it("collects the card, State and the latest milestones", async () => {
    const { local, state } = await setup();
    const { task } = await local.tasks.create({ title: "Bind me", description: "Details." });
    await local.state.writeSection(task.id, "state", "Step: two", {
      expectedVersion: 0,
      author: "a",
    });
    for (let index = 1; index <= 7; index++)
      await local.milestones.append(task.id, { body: `Milestone ${index}`, author: "a" });

    const context = await state.boundContext(call, task.id);
    const text = formatBoundContext(context);

    expect(text).toContain(`${task.id} Bind me`);
    expect(text).toContain("Details.");
    expect(text).toContain("Step: two");
    expect(text).toContain("Milestone 7");
    expect(text).toContain("Milestone 3");
    expect(text).not.toContain("Milestone 2");
  });

  it("lets the session replace the State it was given without reading it again", async () => {
    const { local, state } = await setup();
    const { task } = await local.tasks.create({ title: "T" });
    await local.state.writeSection(task.id, "state", "old", { expectedVersion: 0, author: "a" });
    await state.boundContext(call, task.id);
    const saved = await state.writeWhole(call, stateAddress(task.id), "new");
    expect(saved.version).toBe(2);
  });

  it("does not count a cut State as read", async () => {
    const { local, state } = await setup();
    const { task } = await local.tasks.create({ title: "T" });
    await local.state.writeSection(task.id, "state", "x".repeat(STATE_LIMIT + 10), {
      expectedVersion: 0,
      author: "a",
    });
    const context = await state.boundContext(call, task.id);
    const text = formatBoundContext(context);
    expect(context.state).toMatchObject({ ok: true, value: { truncated: true } });
    expect(text.length).toBeLessThan(STATE_LIMIT + 2000);
    expect(text).toContain(`task://${task.id}/state`);
    await expect(state.writeWhole(call, stateAddress(task.id), "new")).rejects.toMatchObject({
      code: "TASK_MEMORY_READ_FIRST",
    });
  });

  it("reports a failing part with its code and keeps the other parts", async () => {
    const { local, state } = await setup({
      milestones: {
        append: () => Promise.reject(new Error("unused")),
        list: () => Promise.reject(new AgentDataError("AGENT_DATA_UNAVAILABLE", "down")),
      },
    });
    const { task } = await local.tasks.create({ title: "Kept card" });
    await local.state.writeSection(task.id, "state", "Kept state", {
      expectedVersion: 0,
      author: "a",
    });
    const text = formatBoundContext(await state.boundContext(call, task.id));
    expect(text).toContain("Kept card");
    expect(text).toContain("Kept state");
    expect(text).toContain("TASK_MEMORY_UNAVAILABLE");
  });

  it("reports a task the provider does not know and an empty State", async () => {
    const { state } = await setup();
    const context = await state.boundContext(call, "APP-99");
    expect(context.card).toMatchObject({ ok: false, code: "TASK_ISSUE_NOT_FOUND" });
    expect(context.state).toMatchObject({ ok: true, value: { body: "", version: 0 } });
    expect(context.milestones).toMatchObject({ ok: true, value: [] });
    expect(formatBoundContext(context)).toContain("TASK_ISSUE_NOT_FOUND");
  });

  it("has no card when the project's tasks stay with the Linear extension", async () => {
    const { state } = await setup({ withTasks: false });
    const context = await state.boundContext(call, "APP-1");
    expect(context.card).toBeUndefined();
  });
});

/** The parts of the extension API that the binding uses, recording what it does. */
function fakePi() {
  const handlers = new Map<string, ((event: unknown, context: unknown) => unknown)[]>();
  const entries: { type: string; data: unknown }[] = [];
  const sent: { message: Record<string, unknown>; options: Record<string, unknown> | undefined }[] =
    [];
  let tool:
    | {
        execute: (
          id: string,
          params: Record<string, unknown>,
          signal: undefined,
          update: undefined,
          context: { cwd: string },
        ) => Promise<{ content: { text: string }[]; details: unknown }>;
      }
    | undefined;
  const host: unknown = {
    events: createEventBus(),
    on: (name: string, handler: (event: unknown, context: unknown) => unknown) =>
      handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
    sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) =>
      sent.push({ message, options }),
    registerTool: (definition: typeof tool) => {
      tool = definition;
    },
  };
  // oxlint-disable-next-line anti-slop/no-widen-then-assert -- the fake implements only what the binding calls
  const pi = host as ExtensionAPI;
  const emit = async (name: string, event: unknown, context: unknown) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, context);
  };
  const run = async (params: Record<string, unknown>) => {
    const result = await tool?.execute("call", params, undefined, undefined, call);
    return result?.content[0]?.text ?? "";
  };
  /** The task the tool reports as bound, from the structured details of `show`. */
  const bound = async (): Promise<unknown> =>
    (await tool?.execute("call", { action: "show" }, undefined, undefined, call))?.details;
  return { pi, entries, sent, emit, run, bound };
}

function sessionContext(branch: unknown[], idle = true) {
  return {
    cwd: call.cwd,
    isIdle: () => idle,
    sessionManager: { getBranch: () => branch, getSessionId: () => "test-session" },
  };
}

describe("the binding extension", () => {
  it("keeps the binding when Herdr is unavailable or recording fails", async () => {
    const { state } = await setup({ withTasks: false });
    const fake = fakePi();
    registerTaskBinding(fake.pi, state);
    expect(await fake.run({ action: "bind", task: "APP-1" })).toContain("Herdr");
    expect(await fake.bound()).toEqual({ task: "APP-1" });

    const { folder, dispose } = await temporaryFolder("binding-no-hc");
    disposers.push(dispose);
    vi.stubEnv("PATH", folder);
    vi.stubEnv("HC_TERMINAL_ID", "t9");
    fake.pi.events.on("herdr:bridge", (event: unknown) => {
      (event as { provide: (bridge: unknown) => void }).provide({
        origin: () => Promise.reject(new Error("unavailable")),
      });
    });
    const result = await fake.run({ action: "bind", task: "APP-2" });
    expect(result).toContain("label");
    expect(result).toContain("address");
    expect(await fake.bound()).toEqual({ task: "APP-2" });
  });

  it("warns the user about a binding it could not publish only inside Herdr", async () => {
    const { state } = await setup();
    const fake = fakePi();
    registerTaskBinding(fake.pi, state);
    const notify = vi.fn();
    const context = { ...sessionContext([]), hasUI: true, ui: { notify } };
    await fake.emit("session_tree", {}, context);
    expect(notify).not.toHaveBeenCalled();

    // An empty PATH: the label update inside Herdr fails.
    const { folder, dispose } = await temporaryFolder("binding-notify");
    disposers.push(dispose);
    vi.stubEnv("PATH", folder);
    vi.stubEnv("HC_TERMINAL_ID", "t9");
    await fake.emit("session_tree", {}, context);
    expect(notify).toHaveBeenCalledWith(expect.any(String), "warning");
  });

  it("clears a stale terminal label when starting an unbound session", async () => {
    const { folder, dispose } = await temporaryFolder("binding-unbound");
    disposers.push(dispose);
    const log = path.join(folder, "calls");
    await writeFile(
      path.join(folder, "circus"),
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HC_TEST_LOG"\n',
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", folder);
    vi.stubEnv("HC_TEST_LOG", log);
    vi.stubEnv("HC_TERMINAL_ID", "t9");
    const { state } = await setup();
    const fake = fakePi();
    registerTaskBinding(fake.pi, state);
    await fake.emit("session_start", {}, sessionContext([]));
    expect(await readFile(log, "utf8")).toContain("label t9 herdr.task=\n");
  });

  it("restores the label and session address on session start", async () => {
    const { folder, dispose } = await temporaryFolder("binding-restore");
    disposers.push(dispose);
    const log = path.join(folder, "calls");
    await writeFile(
      path.join(folder, "circus"),
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HC_TEST_LOG"\n',
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", folder);
    vi.stubEnv("HC_TEST_LOG", log);
    vi.stubEnv("HC_TERMINAL_ID", "t9");
    const { local, state } = await setup();
    const { task } = await local.tasks.create({ title: "Restored" });
    await local.state.writeSection(
      task.id,
      "agents",
      "- session test-session | terminal: herdr:old/t1 | machine: old | last bind: earlier\n",
      { expectedVersion: 0, author: "test" },
    );
    const fake = fakePi();
    fake.pi.events.on("herdr:bridge", (event: unknown) => {
      (event as { provide: (bridge: unknown) => void }).provide({
        origin: () => Promise.resolve({ terminal: "machine/t9", machine: "machine" }),
      });
    });
    registerTaskBinding(fake.pi, state);
    await fake.emit("session_start", {}, sessionContext([entry(task.id)]));
    expect(await readFile(log, "utf8")).toContain(`label t9 herdr.task=${task.id}`);
    const agents = (await local.state.readSection(task.id, "agents"))?.body ?? "";
    expect(agents).toContain("session test-session | terminal: herdr:machine/t9");
    expect(agents).not.toContain("herdr:old/t1");
    expect(agents.match(/session test-session/g)).toHaveLength(1);
  });

  it("binds after checking the task, shows and clears the binding", async () => {
    const { local, state } = await setup();
    const { task } = await local.tasks.create({ title: "Existing" });
    const fake = fakePi();
    registerTaskBinding(fake.pi, state);

    expect(await fake.bound()).toEqual({ task: null });
    await expect(fake.run({ action: "bind", task: "APP-77" })).rejects.toBeInstanceOf(Error);
    await expect(fake.run({ action: "bind" })).rejects.toBeInstanceOf(Error);
    expect(fake.entries).toEqual([]);

    expect(await fake.run({ action: "bind", task: task.id.toLowerCase() })).toContain("Existing");
    expect(fake.entries).toEqual([{ type: BINDING_ENTRY, data: { task: task.id } }]);
    expect(await fake.bound()).toEqual({ task: task.id });

    await fake.run({ action: "clear" });
    expect(fake.entries.at(-1)).toEqual({ type: BINDING_ENTRY, data: { task: null } });
    expect(await fake.bound()).toEqual({ task: null });
  });

  it("takes the binding from the session branch, and sends nothing after a compaction without one", async () => {
    const { state } = await setup();
    const fake = fakePi();
    registerTaskBinding(fake.pi, state);
    await fake.emit("session_start", {}, sessionContext([]));
    await fake.emit("session_compact", { willRetry: false }, sessionContext([]));
    expect(fake.sent).toEqual([]);

    await fake.emit("session_start", {}, sessionContext([entry("APP-5")]));
    expect(await fake.bound()).toEqual({ task: "APP-5" });
    await fake.emit("session_tree", {}, sessionContext([]));
    expect(await fake.bound()).toEqual({ task: null });
  });

  it("sends the task into the context after a compaction and reports a provider failure", async () => {
    const { local, state } = await setup();
    const { task } = await local.tasks.create({ title: "Compacted" });
    await local.state.writeSection(task.id, "state", "Resume here", {
      expectedVersion: 0,
      author: "a",
    });
    const fake = fakePi();
    registerTaskBinding(fake.pi, state);
    const context = sessionContext([entry(task.id)]);
    await fake.emit("session_start", {}, context);

    await fake.emit("session_compact", { willRetry: false }, context);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.message).toMatchObject({ customType: CONTEXT_MESSAGE, display: true });
    expect(String(fake.sent[0]?.message.content)).toContain("Resume here");
    expect(fake.sent[0]?.options).toEqual({});

    const unreachable = new TaskState(
      () => Promise.reject(new AgentDataError("AGENT_DATA_CONFIG_INVALID", "bad")),
      () => "host/session",
    );
    const broken = fakePi();
    registerTaskBinding(broken.pi, unreachable);
    await broken.emit("session_start", {}, sessionContext([entry(task.id)]));
    await broken.emit("session_compact", { willRetry: false }, context);
    expect(String(broken.sent[0]?.message.content)).toContain("TASK_MEMORY_CONFIG_INVALID");
  });

  it("holds the message for the next prompt when a run has ended but the session is busy", async () => {
    const { local, state } = await setup();
    const { task } = await local.tasks.create({ title: "Busy" });
    const fake = fakePi();
    registerTaskBinding(fake.pi, state);
    const busy = sessionContext([entry(task.id)], false);
    await fake.emit("session_start", {}, busy);

    await fake.emit("session_compact", { willRetry: false }, busy);
    expect(fake.sent[0]?.options).toEqual({ deliverAs: "nextTurn" });

    await fake.emit("session_compact", { willRetry: true }, busy);
    expect(fake.sent[1]?.options).toEqual({});

    await fake.emit("agent_start", {}, busy);
    await fake.emit("session_compact", { willRetry: false }, busy);
    expect(fake.sent[2]?.options).toEqual({});
  });
});
