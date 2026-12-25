import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTENDANCE_ID_LABEL,
  ATTENDANCE_REQUEST_LABEL,
  WORKING_DOCUMENT_LABEL,
  setTerminalLabels,
} from "#herdr/core-rpc.ts";
import {
  isOwnerInput,
  isOwnerTaggedInput,
  registerAttendance,
  startsAttendance,
  workingDocumentAddress,
} from "#herdr/attendance.ts";
import type { Inspection } from "#herdr/timeline.ts";
import { HerdrService } from "#herdr/service.ts";
import { ResourceError } from "pi-agent-ide/api/resource";
import { trackedBridge } from "./fixtures/exited-helper.ts";

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await wait(3);
  }
}

/** The part of the extension API that attendance uses, keeping what it appends to the session. */
function fakePi() {
  const entries: { customType?: string; data?: unknown }[] = [];
  const handlers = new Map<string, ((...args: never[]) => unknown)[]>();
  const pi = {
    on(name: string, handler: (...args: never[]) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      return () => undefined;
    },
    appendEntry(customType: string, data?: unknown) {
      entries.push({ customType, data });
    },
    events: {
      emit() {},
      on() {
        return () => undefined;
      },
    },
  } as never;
  const fire = async (name: string, ...args: unknown[]) => {
    for (const handler of handlers.get(name) ?? []) await handler(...(args as never[]));
    await wait();
  };
  return { pi, entries, fire };
}

async function harness(
  options: {
    owner?: string | undefined;
    sendError?: Error;
    inspection?: Partial<Inspection["inspection"]>;
    coreEndpoint?: string;
    holdOwner?: Promise<void>;
  } = {},
) {
  const sent: { to: string; text: string }[] = [];
  const labels: Record<string, string>[] = [];
  const { pi, entries, fire } = fakePi();
  const value: Inspection = {
    terminal: "workstation/t2",
    name: "helper-fixture",
    state: "live",
    pid: 8,
    session: "helper-session",
    inspection: {
      busy: false,
      failed: false,
      omitted: { calls: 0, reasoning: 0 },
      events: [{ kind: "reply", at: "2026-12-03T00:00:00Z", text: "kind: reply" }],
      ...options.inspection,
    },
  };
  let owner = options.owner;
  const service = {
    terminalId: "t2",
    coreEndpoint: options.coreEndpoint,
    ownerAddress: vi.fn(async () => {
      if (options.holdOwner) await options.holdOwner;
      return owner;
    }),
    selfAddress: vi.fn(async () => "workstation/t2"),
    selfName: vi.fn(async () => "helper-fixture"),
    inspect: vi.fn(async () => value),
    send: vi.fn(async (to: string, text: string) => {
      if (options.sendError) throw options.sendError;
      sent.push({ to, text });
    }),
    setCoreLabels: vi.fn(async (terminal: string, next: Record<string, string>) => {
      labels.push(next);
      if (!options.coreEndpoint) return true;
      await setTerminalLabels(options.coreEndpoint, terminal, next);
      return true;
    }),
  };
  const controller = registerAttendance(pi, service as never, vi.fn());
  return {
    controller,
    service,
    entries,
    labels,
    sent,
    fire,
    setOwner(next: string | undefined) {
      owner = next;
    },
  };
}

async function fakeCore(initialLabels: Record<string, string> = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "herdr-attendance-core-"));
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\herdr-attendance-${path.basename(dir)}`
      : path.join(dir, "core.sock");
  const server = createServer();
  const subscribers = new Set<Socket>();
  let labels = { ...initialLabels };
  let sequence = 0;
  const broadcasts: { type: string; data: unknown }[] = [];
  const writes: Record<string, string>[] = [];
  const reply = (socket: Socket, id: unknown, result: unknown) =>
    socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  const broadcast = (type: string, data: unknown) => {
    broadcasts.push({ type, data });
    const frame = `${JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { seq: ++sequence, terminal: "t2", type, data },
    })}\n`;
    for (const socket of subscribers) socket.write(frame);
  };
  server.on("connection", (socket) => {
    let buffer = "";
    socket.on("error", () => {});
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const request = JSON.parse(line) as {
          id?: unknown;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (request.method === "events.subscribe") {
          subscribers.add(socket);
          socket.on("close", () => subscribers.delete(socket));
          reply(socket, request.id, {
            seq: ++sequence,
            terminals: [
              {
                address: "t2",
                state: "live",
                status: { state: "working" },
                labels: { ...labels },
              },
            ],
          });
        } else if (request.method === "terminal.get") {
          reply(socket, request.id, { labels: { ...labels } });
        } else if (request.method === "terminal.label") {
          const next = { ...(request.params?.labels as Record<string, string>) };
          writes.push(next);
          Object.assign(labels, next);
          reply(socket, request.id, { labels: { ...labels } });
          broadcast("labels", { labels: { ...labels } });
        }
      }
    });
  });
  server.listen(endpoint);
  await once(server, "listening");
  return {
    endpoint,
    labels: () => ({ ...labels }),
    writes,
    broadcasts,
    subscribers: () => subscribers.size,
    broadcastMissedEmpty() {
      const frame = `${JSON.stringify({
        jsonrpc: "2.0",
        method: "missed",
        params: { seq: ++sequence, terminals: [] },
      })}\n`;
      for (const socket of subscribers) socket.write(frame);
    },
    async close() {
      for (const socket of subscribers) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("helper attendance", () => {
  it("starts only on untagged user input and matches the actual owner for tagged input", () => {
    expect(startsAttendance({ source: "interactive", text: "hello" })).toBe(true);
    expect(startsAttendance({ source: "rpc", text: "hello" })).toBe(true);
    expect(
      startsAttendance({
        source: "interactive",
        text: '<hc from="workstation/t1 owner">task</hc>',
      }),
    ).toBe(false);
    expect(
      startsAttendance({ source: "rpc", text: '<hc from="workstation/t1 owner">task</hc>' }),
    ).toBe(false);
    expect(startsAttendance({ source: "extension", text: "wake" })).toBe(false);
    expect(isOwnerInput('<hc from="workstation/t1 owner">task</hc>', "herdr:workstation/t1")).toBe(
      true,
    );
    expect(
      isOwnerInput('<hc from="workstation/t9 sibling">task</hc>', "herdr:workstation/t1"),
    ).toBe(false);
    expect(isOwnerInput('<hc from="workstation/t1 owner">task</hc>', "herdr:workstation/t2")).toBe(
      false,
    );
    expect(isOwnerTaggedInput('user mentions <hc from="x"> later')).toBe(false);
  });

  it("recognizes write targets for the working document", () => {
    expect(workingDocumentAddress("herdr:workstation/t2/working-document")).toBe("workstation/t2");
    expect(workingDocumentAddress("herdr:t2/working-document")).toBe("t2");
    expect(workingDocumentAddress("herdr:t2")).toBeUndefined();
  });

  it("does not start attendance for an agent without an owner", async () => {
    const h = await harness();
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    expect(h.controller.attended()).toBe(false);
    expect(h.labels).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it("reserves a pending start synchronously and cancels it on an owner message", async () => {
    let resolveOwner!: () => void;
    const holdOwner = new Promise<void>((resolve) => {
      resolveOwner = resolve;
    });
    const h = await harness({ owner: "herdr:workstation/t1", holdOwner });
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    expect(h.controller.attended()).toBe(true);
    expect(h.labels).toEqual([]);
    // A sibling tag does not cancel the pending user start.
    await h.fire("input", {
      type: "input",
      source: "rpc",
      text: '<hc from="workstation/t9 sibling">sibling</hc>',
    });
    expect(h.controller.attended()).toBe(true);
    // A real owner write cancels it before any attendance label is written.
    await h.fire("input", {
      type: "input",
      source: "extension",
      text: '<hc from="workstation/t1 owner">owner write</hc>',
    });
    resolveOwner();
    await wait(10);
    expect(h.controller.attended()).toBe(false);
    expect(h.labels).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it("starts one stretch for user input and ends it only on an actual owner write", async () => {
    const h = await harness({ owner: "herdr:workstation/t1" });
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    expect(h.controller.attended()).toBe(true);
    const start = h.labels.find((label) => label["herdr.attendance-id"]);
    expect(start?.["herdr.attendance-id"]).toMatch(/^[0-9a-f-]+$/u);
    expect(start?.["herdr.attendance-request"]).toBe("");
    await h.fire("input", { type: "input", source: "rpc", text: "another user message" });
    expect(h.labels.filter((label) => label["herdr.attendance-id"])).toHaveLength(1);
    // Sibling and child agent tags do not end attendance.
    await h.fire("input", {
      type: "input",
      source: "rpc",
      text: '<hc from="workstation/t9 sibling">sibling</hc>',
    });
    await h.fire("input", {
      type: "input",
      source: "rpc",
      text: '<hc from="workstation/t2 child">child</hc>',
    });
    expect(h.controller.attended()).toBe(true);
    expect(h.labels.at(-1)).not.toMatchObject({ "herdr.attendance-id": "" });
    await h.fire("input", {
      type: "input",
      source: "extension",
      text: '<hc from="workstation/t1 owner">owner write</hc>',
    });
    expect(h.controller.attended()).toBe(false);
    expect(h.labels.at(-1)).toMatchObject({
      "herdr.attendance-id": "",
      "herdr.attendance-request": "",
    });
  });

  it("marks done from a real Core labels frame once and includes the working document", async () => {
    const core = await fakeCore();
    const h = await harness({
      owner: "herdr:workstation/t1",
      coreEndpoint: core.endpoint,
      inspection: { workingDocument: "/work/draft.md" },
    });
    try {
      await until(() => core.subscribers() === 1);
      await h.fire("input", { type: "input", source: "rpc", text: "hello" });
      await until(() => Boolean(core.labels()[ATTENDANCE_ID_LABEL]));
      const token = core.labels()[ATTENDANCE_ID_LABEL];
      expect(token).toBeTruthy();
      if (!token) throw new Error("missing attendance token");
      await h.controller.setWorkingDocument("/work/current.md");
      await until(() => core.labels()[WORKING_DOCUMENT_LABEL] === "/work/current.md");
      // A Core snapshot omitting this terminal is a label outage, not leaving attendance.
      core.broadcastMissedEmpty();
      await wait(20);
      expect(h.controller.attended()).toBe(true);
      expect(h.sent).toEqual([]);
      expect(core.labels()[ATTENDANCE_ID_LABEL]).toBe(token);
      // The user's Mark as done reaches the helper through the real Core labels event.
      await setTerminalLabels(core.endpoint, "t2", { [ATTENDANCE_REQUEST_LABEL]: token });
      await until(() => h.sent.length === 1);
      expect(h.controller.attended()).toBe(false);
      expect(h.sent[0].to).toBe("herdr:workstation/t1");
      expect(h.sent[0].text).toContain("User marked helper-fixture as done.");
      expect(h.sent[0].text).toContain("/work/current.md");
      await until(
        () =>
          core.labels()[ATTENDANCE_ID_LABEL] === "" &&
          core.labels()[ATTENDANCE_REQUEST_LABEL] === "",
      );
      expect(h.sent).toHaveLength(1);
    } finally {
      await h.fire("session_shutdown");
      await core.close();
    }
  });

  it("does not consume a Mark as done request when ownership changed or cannot be verified", async () => {
    const h = await harness({ owner: "herdr:workstation/t1" });
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    const token = h.labels.find((label) => label[ATTENDANCE_ID_LABEL])?.[ATTENDANCE_ID_LABEL];
    expect(token).toBeTruthy();
    if (!token) throw new Error("missing attendance token");
    h.setOwner(undefined);
    await h.controller.request(token);
    expect(h.controller.attended()).toBe(true);
    expect(h.sent).toEqual([]);
    // Ownership transfer invalidates the stretch instead of consuming under the new owner.
    h.setOwner("herdr:workstation/t9");
    await h.controller.request(token);
    expect(h.controller.attended()).toBe(false);
    expect(h.sent).toEqual([]);
    expect(h.labels.at(-1)).toMatchObject({
      [ATTENDANCE_ID_LABEL]: "",
      [ATTENDANCE_REQUEST_LABEL]: "",
    });
  });

  it("keeps a known not-submitted handoff for retry after reload using its recorded owner", async () => {
    const error = new ResourceError("HERDR_NOT_SUBMITTED", "herdr:workstation/t1", "not-applied");
    const h = await harness({ owner: "herdr:workstation/t1", sendError: error });
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    const token = h.labels.find((label) => label[ATTENDANCE_ID_LABEL])?.[ATTENDANCE_ID_LABEL];
    expect(token).toBeTruthy();
    if (!token) throw new Error("missing attendance token");
    await h.controller.request(token);
    const pending = h.entries.find((entry) => entry.customType === "herdr-attendance-handoff");
    expect(pending?.data).toMatchObject({ to: "herdr:workstation/t1", status: "pending" });
    const branch = h.entries.map((entry) => ({
      type: "custom",
      customType: entry.customType,
      data: entry.data,
    }));
    const reloaded = await harness({ owner: "herdr:workstation/t1" });
    await reloaded.fire(
      "session_start",
      {},
      {
        sessionManager: { getBranch: () => branch },
      },
    );
    await until(() => reloaded.sent.length === 1);
    expect(reloaded.sent[0].to).toBe("herdr:workstation/t1");
    expect(reloaded.sent[0].text).toContain("User marked helper-fixture as done.");
  });

  it("never blindly replays a handoff whose delivery outcome is unknown", async () => {
    const h = await harness({
      owner: "herdr:workstation/t1",
      sendError: new Error("socket closed during send"),
    });
    const notify = vi.fn();
    const context = { hasUI: true, ui: { notify }, sessionManager: { getBranch: () => [] } };
    await h.fire("session_start", {}, context);
    await h.fire("input", { type: "input", source: "rpc", text: "hello" });
    const token = h.labels.find((label) => label[ATTENDANCE_ID_LABEL])?.[ATTENDANCE_ID_LABEL];
    expect(token).toBeTruthy();
    if (!token) throw new Error("missing attendance token");
    await h.controller.request(token);
    const pending = h.entries.find((entry) => entry.customType === "herdr-attendance-handoff");
    expect(pending?.data).toMatchObject({ to: "herdr:workstation/t1", status: "unknown" });
    // The handoff is lost, so the user hears of it.
    expect(notify).toHaveBeenCalledWith(expect.any(String), "warning");
    const branch = h.entries.map((entry) => ({
      type: "custom",
      customType: entry.customType,
      data: entry.data,
    }));
    const reloaded = await harness({ owner: "herdr:workstation/t1" });
    await reloaded.fire(
      "session_start",
      {},
      {
        sessionManager: { getBranch: () => branch },
      },
    );
    await wait(30);
    expect(reloaded.sent).toEqual([]);
  });

  it("preserves a valid Mark as done request on restore and invalidates a transferred owner", async () => {
    const core = await fakeCore({
      [ATTENDANCE_ID_LABEL]: "saved-token",
      [ATTENDANCE_REQUEST_LABEL]: "saved-token",
    });
    const h = await harness({ owner: "herdr:workstation/t1", coreEndpoint: core.endpoint });
    const context = {
      sessionManager: {
        getBranch: () => [
          {
            type: "custom",
            customType: "herdr-attendance",
            data: { withUser: true, token: "saved-token", owner: "herdr:workstation/t1" },
          },
        ],
      },
    };
    try {
      await until(() => core.subscribers() === 1);
      await h.fire("session_start", {}, context);
      await until(() => h.sent.length === 1);
      expect(h.sent[0].text).toContain("User marked helper-fixture as done.");
      expect(h.sent).toHaveLength(1);
      expect(core.labels()[ATTENDANCE_ID_LABEL]).toBe("");
      expect(core.labels()[ATTENDANCE_REQUEST_LABEL]).toBe("");
    } finally {
      await h.fire("session_shutdown");
      await core.close();
    }

    const moved = await harness({ owner: "herdr:workstation/t9" });
    await moved.fire("session_start", {}, context);
    await wait(10);
    expect(moved.controller.attended()).toBe(false);
    expect(moved.sent).toEqual([]);
    expect(moved.labels.at(-1)).toMatchObject({
      [ATTENDANCE_ID_LABEL]: "",
      [ATTENDANCE_REQUEST_LABEL]: "",
    });
  });
});

/**
 * A real HerdrService for a helper that has read its owner, over a bridge like the App's: the App
 * refuses a message for a Pi that the owner's terminal no longer holds.
 */
async function ownerHarness() {
  const owner = { terminal: "m/t7", pid: 1, session: "owner-session" };
  const self = { terminal: "m/t2", pid: 8, session: "helper-session" };
  const recorded = { terminal: owner.terminal, session: owner.session };
  const delivered: string[] = [];
  let starting = false;
  let attempts = 0;
  const bridge = {
    ...trackedBridge(async (name, args) => {
      if (name === "agent.inspect")
        return {
          ...(args.terminal === owner.terminal ? owner : self),
          state: "live",
          inspection: { busy: false, events: [], omitted: { calls: 0, reasoning: 0 } },
        };
      if (name === "agent.ownership") return { owner: recorded };
      if (name === "agent.list") return { agents: [self, owner] };
      if (name === "agent.send") {
        attempts++;
        if (starting)
          throw new Error(
            "The agent is still starting. Give its first message through create, not send.",
          );
        if (args.pid !== owner.pid || args.session !== owner.session)
          throw new Error(
            "The agent PID or session changed. Inspect it and use the current identity.",
          );
        delivered.push(String(args.message));
        return { outcome: "submitted" };
      }
      throw new Error(`unexpected ${name}`);
    }),
    origin: async () => self,
  };
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide(bridge);
    },
  };
  const service = new HerdrService({ events } as never, () => self.session, {});
  await service.read("herdr:m/t7", 3000);
  const { pi, entries, fire } = fakePi();
  const controller = registerAttendance(pi, service, vi.fn());
  return {
    service,
    delivered,
    attempts: () => attempts,
    /** The owner's Pi process is replaced; a restart keeps its session. */
    restartOwner(session = owner.session) {
      owner.pid++;
      owner.session = session;
    },
    setStarting(value: boolean) {
      starting = value;
    },
    /** The user's Mark as done, after they took the helper over. */
    async markDone() {
      await fire("input", { type: "input", source: "rpc", text: "hello" });
      const attendance = entries.find((entry) => entry.customType === "herdr-attendance");
      const data = attendance?.data as { token?: string } | undefined;
      if (!data?.token) throw new Error("missing attendance token");
      vi.useFakeTimers();
      await controller.request(data.token);
    },
    async retry(times = 1) {
      await vi.advanceTimersByTimeAsync(times * 10_000);
    },
    close() {
      vi.useRealTimers();
      return fire("session_shutdown");
    },
  };
}

describe("a handoff to an owner whose Pi changed", () => {
  afterEach(() => vi.useRealTimers());

  it("reaches a restarted owner of the same session exactly once", async () => {
    const h = await ownerHarness();
    h.restartOwner();
    await h.markDone();
    expect(h.delivered).toEqual([]);
    await h.retry(6);
    expect(h.delivered).toHaveLength(1);
    expect(h.attempts()).toBe(2);
    await h.close();
  });

  it("does the same when a retry is the first to find the owner restarted", async () => {
    const h = await ownerHarness();
    h.setStarting(true);
    await h.markDone();
    h.setStarting(false);
    h.restartOwner();
    await h.retry(6);
    expect(h.delivered).toHaveLength(1);
    expect(h.attempts()).toBe(3);
    await h.close();
  });

  it("sends nothing to an owner of another session", async () => {
    const h = await ownerHarness();
    h.restartOwner("other-session");
    await h.markDone();
    await h.retry(6);
    expect(h.delivered).toEqual([]);
    expect(h.attempts()).toBe(1);
    await h.close();
  });

  it("leaves an agent's own write refused until it reads the owner again", async () => {
    const h = await ownerHarness();
    h.restartOwner();
    for (let write = 0; write < 2; write++)
      await expect(h.service.send("herdr:m/t7", "hello")).rejects.toMatchObject({
        code: "HERDR_STALE_TARGET",
      });
    expect(h.delivered).toEqual([]);
  });
});
