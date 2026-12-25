import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CoreEvents } from "#herdr/core-events.ts";
import { HerdrService } from "#herdr/service.ts";
import { AgentWaiter, signature } from "#herdr/wait.ts";

/** A private plain-mode Core endpoint; each accepted connection receives one subscription. */
async function core() {
  const dir = await mkdtemp(path.join(tmpdir(), "herdr-events-"));
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\herdr-events-${path.basename(dir)}`
      : path.join(dir, "core.sock");
  const server = createServer();
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(endpoint);
  await once(server, "listening");
  return {
    endpoint,
    async subscription() {
      const [socket] = (await once(server, "connection")) as [Socket];
      const [bytes] = (await once(socket, "data")) as [Buffer];
      const request: unknown = JSON.parse(bytes.toString());
      expect(request).toMatchObject({
        jsonrpc: "2.0",
        method: "events.subscribe",
        params: { terminal: "t7" },
      });
      return socket;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const send = (socket: Socket, value: unknown) => socket.write(`${JSON.stringify(value)}\n`);
const snapshot = (socket: Socket, terminals = ["t7"], seq = 1) =>
  send(socket, {
    jsonrpc: "2.0",
    id: 1,
    result: {
      seq,
      terminals: terminals.map((address) => ({
        address,
        state: "live",
        status: { state: "working" },
      })),
    },
  });
const event = (socket: Socket, type: string, seq: number) =>
  send(socket, {
    jsonrpc: "2.0",
    method: "event",
    params: { seq, terminal: "t7", type, data: { status: { state: "working" } } },
  });
const missed = (socket: Socket, terminals: string[], seq: number) =>
  send(socket, {
    jsonrpc: "2.0",
    method: "missed",
    params: {
      seq,
      terminals: terminals.map((address) => ({
        address,
        state: "live",
        status: { state: "working" },
      })),
    },
  });

// A real socket uses the event loop; a generous ceiling only bounds a broken test.
const changed = (events: CoreEvents, version: number) =>
  events.wait(version, 1_000, new AbortController().signal);

function waitHarness(endpoint?: string, terminal = "local/t7", sendStarts = true) {
  let polls = 0;
  let status = "idle";
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide({
        version: 1,
        async origin() {
          return { terminal: "local/t1", pid: 10, session: "owner" };
        },
        async command(name: string, args: Record<string, unknown>) {
          if (name === "agent.list") {
            polls++;
            return { agents: [{ terminal, status, state: "live" }] };
          }
          if (name === "agent.inspect")
            return {
              terminal: args.terminal,
              status,
              state: "live",
              pid: 7,
              session: "child",
              inspection: {
                busy: status === "working",
                failed: false,
                omitted: { calls: 0, reasoning: 0 },
                events: [],
              },
            };
          if (name === "agent.send") {
            if (sendStarts) status = "working";
            return { outcome: "submitted" };
          }
          throw new Error(`unexpected command ${name}`);
        },
      });
    },
  };
  const service = new HerdrService({ events } as never, () => "owner", {
    HC_TERMINAL_ID: "t1",
    HC_TERMINAL_SOCKET: endpoint,
  });
  const waiter = new AgentWaiter(service, async () => 3000, {
    pollMs: 20,
    sendGraceMs: 150,
    maxFailures: 3,
  });
  return {
    service,
    waiter,
    polls: () => polls,
    setStatus: (value: string) => {
      status = value;
    },
  };
}

it("does not infer absence from a malformed Core snapshot", async () => {
  const fake = await core();
  const events = new CoreEvents(fake.endpoint, "t7");
  try {
    const socket = await fake.subscription();
    const version = events.version;
    send(socket, { jsonrpc: "2.0", id: 1, result: { seq: 1, terminals: [{}] } });
    await changed(events, version);
    expect(events.absent).toBe(false);
  } finally {
    events.close();
    await fake.close();
  }
});
it("stops polling an unchanged local idle helper and rechecks immediately when sent a message", async () => {
  const fake = await core();
  const h = waitHarness(fake.endpoint);
  const target = { source: "herdr:local/t7", terminal: "local/t7", listed: "local/t7" };
  const value = await h.service.inspect(target.source);
  const initial = { signature: signature([{ target, value }]) };
  h.service.render(value, 3000);
  const next = fake.subscription();
  const controller = new AbortController();
  let working!: () => void;
  const seenWorking = new Promise<void>((resolve) => {
    working = resolve;
  });
  const follow = h.waiter.settle([target], controller.signal, {
    after: initial.signature,
    onStatus: (_terminal, status) => {
      if (status === "working") working();
    },
  });
  try {
    const socket = await next;
    snapshot(socket);
    // Allow two unchanged polls, then check a window several times longer than pollMs.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const quiet = h.polls();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(h.polls()).toBe(quiet);
    await h.service.send(target.source, "fixture message");
    await Promise.race([
      seenWorking,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("send did not wake follower")), 500),
      ),
    ]);
  } finally {
    controller.abort(new Error("test complete"));
    await expect(follow).rejects.toThrow("test complete");
    await fake.close();
  }
});

it("does not poll a working local helper between Core events", async () => {
  const fake = await core();
  const h = waitHarness(fake.endpoint);
  const target = { source: "herdr:local/t7", terminal: "local/t7", listed: "local/t7" };
  const value = await h.service.inspect(target.source);
  h.service.render(value, 3000);
  const initial = { signature: signature([{ target, value }]) };
  const next = fake.subscription();
  const controller = new AbortController();
  const follow = h.waiter.settle([target], controller.signal, { after: initial.signature });
  try {
    const socket = await next;
    snapshot(socket);
    await h.service.send(target.source, "fixture message");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = h.polls();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(h.polls()).toBe(before);
  } finally {
    controller.abort(new Error("test complete"));
    await expect(follow).rejects.toThrow("test complete");
    await fake.close();
  }
});

it("keeps polling a local helper whose Core snapshot has no program status", async () => {
  const fake = await core();
  const h = waitHarness(fake.endpoint);
  const target = { source: "herdr:local/t7", terminal: "local/t7", listed: "local/t7" };
  const value = await h.service.inspect(target.source);
  const initial = signature([{ target, value }]);
  const next = fake.subscription();
  const controller = new AbortController();
  const follow = h.waiter.settle([target], controller.signal, { after: initial });
  try {
    const socket = await next;
    send(socket, {
      jsonrpc: "2.0",
      id: 1,
      result: { seq: 1, terminals: [{ address: "t7", status: null }] },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = h.polls();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.polls() - before).toBeGreaterThanOrEqual(2);
  } finally {
    controller.abort(new Error("test complete"));
    await expect(follow).rejects.toThrow("test complete");
    await fake.close();
  }
});

it("compares complete stop signatures when a local helper has no status reporter", async () => {
  const fake = await core();
  const h = waitHarness(fake.endpoint);
  const target = { source: "herdr:local/t7", terminal: "local/t7", listed: "local/t7" };
  h.setStatus("working");
  const next = fake.subscription();
  const controller = new AbortController();
  const follow = h.waiter.settle([target], controller.signal, {
    after: "different",
    same: () => true,
  });
  try {
    const socket = await next;
    send(socket, {
      jsonrpc: "2.0",
      id: 1,
      result: { seq: 1, terminals: [{ address: "t7", state: "live", status: null }] },
    });
    h.setStatus("idle");
    const result = await Promise.race([
      follow,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("fallback did not report changed stop")), 1000),
      ),
    ]);
    expect(result.eventDriven).toBe(false);
  } finally {
    controller.abort();
    await fake.close();
  }
});

it("rechecks when an unacknowledged send's grace expires without a Core event", async () => {
  const fake = await core();
  const h = waitHarness(fake.endpoint, "local/t7", false);
  const target = { source: "herdr:local/t7", terminal: "local/t7", listed: "local/t7" };
  const value = await h.service.inspect(target.source);
  h.service.render(value, 3000);
  await h.service.send(target.source, "fixture message");
  const next = fake.subscription();
  const controller = new AbortController();
  const follow = h.waiter.settle([target], controller.signal);
  try {
    snapshot(await next);
    const result = await Promise.race([
      follow,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("grace did not expire")), 1000),
      ),
    ]);
    expect(result.observations[0].value?.terminal).toBe(target.terminal);
  } finally {
    controller.abort();
    await fake.close();
  }
});

it("keeps polling idle helpers not verifiably visible in the local Core", async () => {
  const fake = await core();
  const h = waitHarness(fake.endpoint, "remote/t7");
  const target = { source: "herdr:remote/t7", terminal: "remote/t7", listed: "remote/t7" };
  const initial = await h.waiter.settle([target], new AbortController().signal);
  const controller = new AbortController();
  const follow = h.waiter.settle([target], controller.signal, { after: initial.signature });
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = h.polls();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(h.polls() - before).toBeGreaterThanOrEqual(2);
  } finally {
    controller.abort(new Error("test complete"));
    await expect(follow).rejects.toThrow("test complete");
    await fake.close();
  }
});

describe("Core event wakeups", () => {
  it("subscribes to one terminal and wakes for its snapshot and changes, including changes before wait", async () => {
    const fake = await core();
    const next = fake.subscription();
    const events = new CoreEvents(fake.endpoint, "t7");
    try {
      const socket = await next;
      expect(events.visible).toBe(false);
      let version = events.version;
      snapshot(socket);
      await changed(events, version);
      expect(events.visible).toBe(true);
      version = events.version;
      event(socket, "status", 2);
      await changed(events, version);
      expect(events.version).toBeGreaterThan(version);

      // A caller that finished inspecting after the event must not go to sleep on the old version.
      await expect(
        events.wait(version, 5_000, new AbortController().signal),
      ).resolves.toBeUndefined();
      version = events.version;
      missed(socket, [], 4);
      await changed(events, version);
      expect(events.visible).toBe(false);
      version = events.version;
      missed(socket, ["t7"], 5);
      await changed(events, version);
      expect(events.visible).toBe(true);
    } finally {
      events.close();
      await fake.close();
    }
  });

  it("switches between polling and event following as the reported status appears or clears", async () => {
    const fake = await core();
    const next = fake.subscription();
    const events = new CoreEvents(fake.endpoint, "t7");
    try {
      const socket = await next;
      let version = events.version;
      send(socket, {
        jsonrpc: "2.0",
        id: 1,
        result: { seq: 1, terminals: [{ address: "t7", status: null }] },
      });
      await changed(events, version);
      expect(events.visible).toBe(false);
      version = events.version;
      event(socket, "status", 2);
      await changed(events, version);
      expect(events.visible).toBe(true);
      version = events.version;
      send(socket, {
        jsonrpc: "2.0",
        method: "event",
        params: { seq: 3, terminal: "t7", type: "status", data: { status: null } },
      });
      await changed(events, version);
      expect(events.visible).toBe(false);
    } finally {
      events.close();
      await fake.close();
    }
  });

  it("does not trust notifications before the subscribe snapshot", async () => {
    const fake = await core();
    const next = fake.subscription();
    const events = new CoreEvents(fake.endpoint, "t7");
    try {
      const socket = await next;
      const version = events.version;
      event(socket, "created", 1);
      await changed(events, version);
      expect(events.visible).toBe(false);
      expect(events.version).toBeGreaterThan(version);
    } finally {
      events.close();
      await fake.close();
    }
  });

  it("ignores an older event after a missed snapshot", async () => {
    const fake = await core();
    const next = fake.subscription();
    const events = new CoreEvents(fake.endpoint, "t7");
    try {
      const socket = await next;
      let version = events.version;
      snapshot(socket);
      await changed(events, version);
      version = events.version;
      missed(socket, [], 10);
      await changed(events, version);
      expect(events.visible).toBe(false);
      version = events.version;
      event(socket, "created", 9);
      event(socket, "status", 11);
      await changed(events, version);
      expect(events.visible).toBe(false);
      expect(events.version).toBe(version + 1);
    } finally {
      events.close();
      await fake.close();
    }
  });

  it("falls back after disconnection, then reconnects and reconciles a fresh snapshot", async () => {
    const fake = await core();
    let next = fake.subscription();
    const events = new CoreEvents(fake.endpoint, "t7");
    try {
      let socket = await next;
      let version = events.version;
      snapshot(socket);
      await changed(events, version);
      expect(events.visible).toBe(true);
      version = events.version;
      next = fake.subscription();
      socket.destroy();
      await changed(events, version);
      expect(events.visible).toBe(false);
      socket = await next;
      version = events.version;
      snapshot(socket, ["t7"], 20);
      await changed(events, version);
      expect(events.visible).toBe(true);
    } finally {
      events.close();
      await fake.close();
    }
  }, 8_000);

  it("rejects malformed replies, wakes waiters on loss, and honours cancellation", async () => {
    const fake = await core();
    const next = fake.subscription();
    const events = new CoreEvents(fake.endpoint, "t7");
    try {
      const socket = await next;
      const version = events.version;
      socket.write("{not-json}\n");
      await changed(events, version);
      expect(events.visible).toBe(false);
      const controller = new AbortController();
      const pending = events.wait(events.version, 5_000, controller.signal);
      controller.abort(new Error("cancelled"));
      await expect(pending).rejects.toThrow("cancelled");
    } finally {
      events.close();
      await fake.close();
    }
  });
});
