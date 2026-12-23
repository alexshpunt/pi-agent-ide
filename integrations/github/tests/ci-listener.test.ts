import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { connectCiListener } from "#github/broker/listener.ts";
import { CiNoticeClient } from "#github/ci-notice.ts";

const dirs: string[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];
const oldSocket = process.env.PI_GITHUB_BROKER_SOCKET;

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  if (oldSocket === undefined) delete process.env.PI_GITHUB_BROKER_SOCKET;
  else process.env.PI_GITHUB_BROKER_SOCKET = oldSocket;
});

async function setup(binding: unknown, pendingEvent?: { id: string; project: string }) {
  const dir = await mkdtemp(join(tmpdir(), "ci-listener-"));
  dirs.push(dir);
  await writeFile(join(dir, ".linear-project"), JSON.stringify(binding));
  const socketPath = join(dir, "broker.sock");
  const sessionFile = join(dir, "session.jsonl");
  process.env.PI_GITHUB_BROKER_SOCKET = socketPath;
  const received: unknown[] = [];
  const pending = pendingEvent ? [pendingEvent] : [];
  let client: Socket | undefined;
  const server = createServer((socket) => {
    sockets.push(socket);
    client = socket;
    let buffer = "";
    socket.on("data", (data) => {
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const frame = JSON.parse(line) as { type: string; projects?: string[]; id?: string };
        received.push(frame);
        if (frame.type === "subscribe") {
          for (const event of pending) {
            if (frame.projects?.includes(event.project)) {
              socket.write(
                `${JSON.stringify({ type: "ci", ...event, message: "fixture-ci-message" })}\n`,
              );
            }
          }
        } else if (frame.type === "ack") {
          const index = pending.findIndex((event) => event.id === frame.id);
          if (index !== -1) pending.splice(index, 1);
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const handlers = new Map<string, (...args: never[]) => unknown>();
  const sendMessage = vi.fn();
  const pi = {
    on: (name: string, handler: (...args: never[]) => unknown) => handlers.set(name, handler),
    sendMessage,
    events: { on: () => {} },
  };
  connectCiListener(pi as never, new CiNoticeClient(pi as never));
  const handler = (name: string) => {
    const result = handlers.get(name);
    if (!result) throw new Error(`Missing handler: ${name}`);
    return result;
  };
  const ready = () => handler("agent_end")(undefined as never, {} as never);
  let idle = true;
  let pendingMessages = false;
  const setIdle = (value: boolean) => {
    idle = value;
  };
  const setPendingMessages = (value: boolean) => {
    pendingMessages = value;
  };
  const start = async (
    mode = "tui",
    persisted = true,
    cwd = dir,
    initiallyReady = true,
    reason = "startup",
  ) => {
    await handler("session_start")(
      { reason } as never,
      {
        cwd,
        mode,
        isIdle: () => idle,
        hasPendingMessages: () => pendingMessages,
        sessionManager: {
          getSessionFile: () => (persisted ? sessionFile : undefined),
          getSessionId: () => "session-1",
          getEntries: () => [],
        },
      } as never,
    );
    if (initiallyReady) await ready();
  };
  const stop = () => handler("session_shutdown")(undefined as never, {} as never);
  const persist = async (id: string) => {
    await appendFile(
      sessionFile,
      `${JSON.stringify({ type: "custom_message", customType: "github-ci-broker", details: { id } })}\n`,
    );
    await handler("message_end")(undefined as never, {} as never);
  };
  const deliver = (id: string, project = "p1") =>
    client?.write(
      `${JSON.stringify({ type: "ci", id, project, message: "fixture-ci-message" })}\n`,
    );
  const clientSocket = () => client;
  return {
    dir,
    start,
    ready,
    stop,
    received,
    sendMessage,
    pending,
    client: clientSocket,
    deliver,
    persist,
    setIdle,
    setPendingMessages,
  };
}

it("subscribes from a nested directory using the nearest binding", async () => {
  const test = await setup({ listen: "ci", project: "outer" });
  const inner = join(test.dir, "inner");
  const cwd = join(inner, "nested");
  await mkdir(cwd, { recursive: true });
  await writeFile(
    join(inner, ".linear-project"),
    JSON.stringify({ listen: "ci", project: "inner" }),
  );
  await test.start("tui", true, cwd);
  await vi.waitFor(() =>
    expect(test.received).toEqual([
      { type: "subscribe", projects: ["inner"], session: "session-1" },
    ]),
  );
  await test.stop();
});

it.skipIf(process.platform === "win32")(
  "uses the physical ancestors of a symlinked cwd",
  async () => {
    const test = await setup({ listen: "ci", project: "lexical" });
    const physical = join(test.dir, "physical");
    const actual = join(physical, "actual");
    const link = join(test.dir, "link");
    await mkdir(actual, { recursive: true });
    await writeFile(
      join(physical, ".linear-project"),
      JSON.stringify({ listen: "ci", project: "physical" }),
    );
    await symlink(actual, link, "dir");
    await test.start("tui", true, link);
    await vi.waitFor(() =>
      expect(test.received).toEqual([
        { type: "subscribe", projects: ["physical"], session: "session-1" },
      ]),
    );
    await test.stop();
  },
);
it("does not fall back past a nearer binding without a subscription", async () => {
  const test = await setup({ listen: "ci", project: "outer" });
  const inner = join(test.dir, "inner");
  const cwd = join(inner, "nested");
  await mkdir(cwd, { recursive: true });
  await writeFile(join(inner, ".linear-project"), JSON.stringify({ project: "inner" }));
  await test.start("tui", true, cwd);
  expect(test.received).toEqual([]);
  await test.stop();
});

it.each(["startup", "reload"])(
  "wakes an idle session after the startup grace on %s",
  async (reason) => {
    const test = await setup({ listen: "ci", project: "p1" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await test.start("tui", true, test.dir, false, reason);
      // Socket I/O uses real event-loop turns even while the clock is controlled.
      for (let i = 0; i < 100 && !test.client(); i++) await new Promise(setImmediate);
      expect(test.client()).toBeDefined();
      test.deliver("idle-event");
      for (let i = 0; i < 20; i++) await new Promise(setImmediate);
      expect(test.sendMessage).not.toHaveBeenCalled();
      test.setPendingMessages(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(test.sendMessage).not.toHaveBeenCalled();
      test.setPendingMessages(false);
      test.setIdle(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(test.sendMessage).not.toHaveBeenCalled();
      test.setIdle(true);
      await vi.advanceTimersByTimeAsync(1_000);
      // Delivery first reads the session file, which can take any number of event-loop turns.
      // Wait in real time without vi.waitFor, which would also move the faked clock.
      const deadline = performance.now() + 2_000;
      while (test.sendMessage.mock.calls.length === 0 && performance.now() < deadline)
        await new Promise(setImmediate);
      for (let i = 0; i < 20; i++) await new Promise(setImmediate);
      expect(test.sendMessage).toHaveBeenCalledTimes(1);
      expect(test.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ details: { id: "idle-event" } }),
        expect.anything(),
      );
    } finally {
      await test.stop();
      vi.useRealTimers();
    }
  },
);
it("holds startup events through reconnect, then delivers them once in order", async () => {
  const test = await setup({ listen: "ci", project: "p1" });
  await test.start("tui", true, test.dir, false);
  await vi.waitFor(() => expect(test.received).toHaveLength(1));
  test.deliver("first");
  test.deliver("second");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(test.sendMessage).not.toHaveBeenCalled();
  expect(test.received).toHaveLength(1);
  test.client()?.destroy();
  await vi.waitFor(
    () =>
      expect(
        test.received.filter((v) => (v as { type: string }).type === "subscribe"),
      ).toHaveLength(2),
    { timeout: 3000 },
  );
  test.deliver("first");
  test.deliver("second");
  test.deliver("third");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(test.sendMessage).not.toHaveBeenCalled();
  await test.ready();
  await vi.waitFor(() => expect(test.sendMessage).toHaveBeenCalledTimes(3));
  expect(test.sendMessage).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({ details: { id: "first" } }),
    expect.anything(),
  );
  expect(test.sendMessage).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ details: { id: "second" } }),
    expect.anything(),
  );
  expect(test.sendMessage).toHaveBeenNthCalledWith(
    3,
    expect.objectContaining({ details: { id: "third" } }),
    expect.anything(),
  );
  expect(test.received.filter((v) => (v as { type: string }).type === "ack")).toEqual([]);
  for (const id of ["first", "second", "third"]) await test.persist(id);
  await vi.waitFor(() =>
    expect(test.received.filter((v) => (v as { type: string }).type === "ack")).toHaveLength(3),
  );
  await test.stop();
});

it("does not redeliver an unpersisted follow-up after reconnect", async () => {
  const test = await setup({ listen: "ci", project: "p1" });
  await test.start();
  await vi.waitFor(() => expect(test.received).toHaveLength(1));
  test.deliver("first");
  await vi.waitFor(() => expect(test.sendMessage).toHaveBeenCalledTimes(1));
  test.client()?.destroy();
  await vi.waitFor(
    () =>
      expect(
        test.received.filter((v) => (v as { type: string }).type === "subscribe"),
      ).toHaveLength(2),
    { timeout: 3000 },
  );
  test.deliver("first");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(test.sendMessage).toHaveBeenCalledTimes(1);
  expect(test.received).not.toContainEqual({ type: "ack", id: "first" });
  await test.persist("first");
  await vi.waitFor(() => expect(test.received).toContainEqual({ type: "ack", id: "first" }));
  await test.stop();
});

it("acknowledges a follow-up only after it is present in the session file", async () => {
  const test = await setup({ listen: "ci", project: "p1", projects: ["p2", "p1"] });
  await test.start();
  await vi.waitFor(() =>
    expect(test.received).toEqual([
      { type: "subscribe", projects: ["p1", "p2"], session: "session-1" },
    ]),
  );
  test.deliver("event-1");
  await vi.waitFor(() => expect(test.sendMessage).toHaveBeenCalledTimes(1));
  expect(test.received).not.toContainEqual({ type: "ack", id: "event-1" });
  expect(test.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ content: "fixture-ci-message", details: { id: "event-1" } }),
    { triggerTurn: true, deliverAs: "followUp" },
  );
  await test.persist("event-1");
  await vi.waitFor(() => expect(test.received).toContainEqual({ type: "ack", id: "event-1" }));
  await test.stop();
});

it("deduplicates persisted deliveries after reconnect", async () => {
  const test = await setup({ listen: "ci", project: "p1" });
  await test.start();
  await vi.waitFor(() => expect(test.received).toHaveLength(1));
  test.deliver("event-1");
  await vi.waitFor(() => expect(test.sendMessage).toHaveBeenCalledTimes(1));
  test.client()?.destroy();
  await test.persist("event-1");
  await vi.waitFor(
    () =>
      expect(
        test.received.filter((v) => (v as { type: string }).type === "subscribe"),
      ).toHaveLength(2),
    { timeout: 3000 },
  );
  test.deliver("event-1");
  await vi.waitFor(() => expect(test.received).toContainEqual({ type: "ack", id: "event-1" }));
  expect(test.sendMessage).toHaveBeenCalledTimes(1);
  await test.stop();
});

it("subscribes to alarms without a project binding", async () => {
  const test = await setup({ listen: ["alarms"] });
  await test.start();
  await vi.waitFor(() =>
    expect(test.received).toEqual([
      { type: "subscribe", projects: [":alarms"], session: "session-1" },
    ]),
  );
  test.deliver("alarm-1", ":alarms");
  await vi.waitFor(() => expect(test.sendMessage).toHaveBeenCalledTimes(1));
  await test.persist("alarm-1");
  await vi.waitFor(() => expect(test.received).toContainEqual({ type: "ack", id: "alarm-1" }));
  await test.stop();
});

it("ignores malformed events and events for other projects", async () => {
  const test = await setup({ listen: "ci", project: "p1" });
  await test.start();
  await vi.waitFor(() => expect(test.received).toHaveLength(1));
  test
    .client()
    ?.write(
      `not-json\n${JSON.stringify({ type: "ci", id: "other", project: "p2", message: "wrong" })}\n`,
    );
  test.deliver("ok");
  await vi.waitFor(() => expect(test.sendMessage).toHaveBeenCalledTimes(1));
  await test.persist("ok");
  await vi.waitFor(() => expect(test.received).toContainEqual({ type: "ack", id: "ok" }));
  expect(test.received).not.toContainEqual({ type: "ack", id: "other" });
  await test.stop();
});

it.each([
  ["tui", false],
  ["rpc", false],
  ["print", true],
  ["json", true],
  ["rpc", true],
])("does not subscribe for ineligible %s sessions (persisted: %s)", async (mode, persisted) => {
  const previous = process.env.PI_HERDR_RPC_OWNER;
  process.env.PI_HERDR_RPC_OWNER = String(process.ppid + 1);
  try {
    const test = await setup({ listen: ["alarms"] });
    await test.start(mode, persisted);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(test.client()).toBeUndefined();
    expect(test.sendMessage).not.toHaveBeenCalled();
    await test.stop();
  } finally {
    if (previous === undefined) delete process.env.PI_HERDR_RPC_OWNER;
    else process.env.PI_HERDR_RPC_OWNER = previous;
  }
});

it.each([
  ["tui", "ci", "p1"],
  ["rpc", "alarms", ":alarms"],
])("leaves pending %s guest events for a host listener", async (mode, channel, project) => {
  const previousGuest = process.env.HERDR_GUEST;
  const previousOwner = process.env.PI_HERDR_RPC_OWNER;
  process.env.HERDR_GUEST = "1";
  process.env.PI_HERDR_RPC_OWNER = String(process.ppid);
  const event = { id: "pending-event", project };
  const test = await setup({ listen: channel, project: "p1" }, event);
  try {
    await test.start(mode);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(test.client()).toBeUndefined();
    expect(test.received).toEqual([]);
    expect(test.sendMessage).not.toHaveBeenCalled();
    expect(test.pending).toEqual([event]);

    delete process.env.HERDR_GUEST;
    await test.start(mode);
    await vi.waitFor(() =>
      expect(test.received).toEqual([
        { type: "subscribe", projects: [project], session: "session-1" },
      ]),
    );
    await vi.waitFor(() => expect(test.sendMessage).toHaveBeenCalledTimes(1));
    expect(test.pending).toEqual([event]);
    expect(test.received).not.toContainEqual({ type: "ack", id: "pending-event" });
    await test.persist("pending-event");
    await vi.waitFor(() =>
      expect(test.received).toContainEqual({ type: "ack", id: "pending-event" }),
    );
    expect(test.pending).toEqual([]);
  } finally {
    await test.stop();
    if (previousGuest === undefined) delete process.env.HERDR_GUEST;
    else process.env.HERDR_GUEST = previousGuest;
    if (previousOwner === undefined) delete process.env.PI_HERDR_RPC_OWNER;
    else process.env.PI_HERDR_RPC_OWNER = previousOwner;
  }
});

it("subscribes for a persisted Herdr RPC session", async () => {
  const previous = process.env.PI_HERDR_RPC_OWNER;
  process.env.PI_HERDR_RPC_OWNER = String(process.ppid);
  try {
    const test = await setup({ listen: ["alarms"] });
    await test.start("rpc");
    await vi.waitFor(() =>
      expect(test.received).toEqual([
        { type: "subscribe", projects: [":alarms"], session: "session-1" },
      ]),
    );
    await test.stop();
  } finally {
    if (previous === undefined) delete process.env.PI_HERDR_RPC_OWNER;
    else process.env.PI_HERDR_RPC_OWNER = previous;
  }
});

it("does not listen in an ordinary project folder", async () => {
  const test = await setup({ project: "p1" });
  await test.start();
  expect(test.client()).toBeUndefined();
  await test.stop();
});

it("does not acknowledge an event that Pi rejects", async () => {
  const test = await setup({ listen: "ci", project: "p1" });
  test.sendMessage.mockImplementation(() => {
    throw new Error("not queued");
  });
  await test.start();
  await vi.waitFor(() => expect(test.client()).toBeDefined());
  test.deliver("event-2");
  await vi.waitFor(() => expect(test.sendMessage).toHaveBeenCalled());
  expect(test.received).not.toContainEqual({ type: "ack", id: "event-2" });
  await test.stop();
});
