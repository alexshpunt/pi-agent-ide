import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createBrokerSocket, runEventStream } from "#github/broker/transport.ts";

describe("GitHub stream transport", () => {
  it("authenticates, resumes and dispatches fragmented event and reset frames in order", async () => {
    const requests: string[] = [];
    const events: unknown[] = [];
    const abort = new AbortController();
    const payload = {
      seq: 42,
      delivery: "delivery",
      event: "receiver_deploy",
      receivedAt: "2026-01-01",
      repository: "owner/repo",
      defaultBranch: "develop",
      payload: { status: "failed" },
    };
    const server = createServer((request, response) => {
      requests.push(`${request.url} ${request.headers.authorization} ${request.headers.accept}`);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write(
        'event: reset\r\ndata: {"oldestSeq":40,"latestSeq":42}\r\n\r\nid: 42\nevent: git',
      );
      response.write(`hub\ndata: ${JSON.stringify(payload)}\n\n`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No server address");
    try {
      await runEventStream({
        url: `http://127.0.0.1:${address.port}`,
        token: "test-token",
        signal: abort.signal,
        getLastSeq: () => 39,
        onConnected: async () => {
          events.push("connected");
        },
        onReset: async (value) => {
          events.push(value);
        },
        onEvent: async (event) => {
          events.push(event);
          abort.abort();
        },
        onDown: () => {
          throw new Error("Unexpected down");
        },
        onRecovery: () => {
          throw new Error("Unexpected recovery");
        },
      });
      expect(requests).toEqual([
        "/github/events/stream?after=39 Bearer test-token text/event-stream",
      ]);
      expect(events).toEqual(["connected", { oldestSeq: 40, latestSeq: 42 }, payload]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("stream reconnection", () => {
  it("resumes from the latest durably processed sequence after a disconnect", async () => {
    const requests: string[] = [];
    const abort = new AbortController();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let lastSeq = 10;
    const server = createServer((request, response) => {
      requests.push(request.url ?? "");
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const seq = requests.length === 1 ? 11 : 12;
      const event = {
        seq,
        delivery: `delivery-${seq}`,
        event: "check_run",
        receivedAt: "2026-01-01",
        repository: "owner/repo",
        defaultBranch: "main",
        payload: {},
      };
      response.end(`id: ${seq}\nevent: github\ndata: ${JSON.stringify(event)}\n\n`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No server address");
    try {
      await runEventStream({
        url: `http://127.0.0.1:${address.port}`,
        token: "token",
        signal: abort.signal,
        getLastSeq: () => lastSeq,
        onConnected: async () => {},
        onReset: async () => {},
        onEvent: async (event) => {
          lastSeq = event.seq;
          if (lastSeq === 12) abort.abort();
        },
        onDown: () => {},
        onRecovery: () => {},
      });
      expect(requests).toEqual([
        "/github/events/stream?after=10",
        "/github/events/stream?after=11",
      ]);
      expect(lastSeq).toBe(12);
      const closes = log.mock.calls.map((call): unknown => call[1]);
      expect(closes).toHaveLength(2);
      expect(closes[0]).toMatchObject({ reason: "server-close" });
      expect(closes[1]).toMatchObject({ reason: "shutdown" });
      for (const close of closes) {
        expect(typeof (close as { lifetimeMs: unknown }).lifetimeMs).toBe("number");
      }
    } finally {
      log.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("stream close diagnostics", () => {
  it("reports a heartbeat timeout even when the body reader loses the abort reason", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const log = vi.spyOn(console, "error").mockImplementation(() => abort.abort());
    vi.stubGlobal("fetch", (_url: unknown, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init.signal?.addEventListener("abort", () => controller.error(new Error("body aborted")));
        },
      });
      return Promise.resolve(
        new Response(body, { headers: { "content-type": "text/event-stream" } }),
      );
    });
    try {
      const running = runEventStream({
        url: "http://localhost",
        token: "token",
        signal: abort.signal,
        getLastSeq: () => undefined,
        onConnected: async () => {},
        onReset: async () => {},
        onEvent: async () => {},
        onDown: () => {},
        onRecovery: () => {},
      });
      await vi.advanceTimersByTimeAsync(90_000);
      await running;
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]?.[1] as unknown).toMatchObject({ reason: "heartbeat-timeout" });
    } finally {
      abort.abort();
      log.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("reports an HTTP rejection and its status", async () => {
    const abort = new AbortController();
    const log = vi.spyOn(console, "error").mockImplementation(() => abort.abort());
    const server = createServer((_request, response) => {
      response.writeHead(503);
      response.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No server address");
    try {
      await runEventStream({
        url: `http://127.0.0.1:${address.port}`,
        token: "token",
        signal: abort.signal,
        getLastSeq: () => undefined,
        onConnected: async () => {},
        onReset: async () => {},
        onEvent: async () => {},
        onDown: () => {},
        onRecovery: () => {},
      });
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]?.[1] as unknown).toMatchObject({
        reason: "http-status",
        httpStatus: 503,
      });
    } finally {
      log.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("stream availability alarm", () => {
  it("fires once after three minutes without activity and reports recovery once", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const down = vi.fn();
    const recovery = vi.fn();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(body, { headers: { "content-type": "text/event-stream" } }),
        ),
    );
    try {
      const running = runEventStream({
        url: "http://localhost",
        token: "token",
        signal: abort.signal,
        getLastSeq: () => undefined,
        onConnected: async () => {},
        onReset: async () => {},
        onEvent: async () => {},
        onDown: down,
        onRecovery: recovery,
      });
      await vi.advanceTimersByTimeAsync(179_000);
      expect(down).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(down).toHaveBeenCalledTimes(1);
      stream.enqueue(
        new TextEncoder().encode('event: heartbeat\ndata: {"time":"now","latestSeq":1}\n\n'),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(recovery).toHaveBeenCalledTimes(1);
      abort.abort();
      stream.close();
      await running;
    } finally {
      abort.abort();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("local broker socket", () => {
  it("routes CI to subscribed projects and push events to clients", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ci-socket-"));
    const path = join(dir, "broker.sock");
    const acks: string[] = [];
    const server = await createBrokerSocket({
      path,
      onSubscribe: (client) => client.send({ type: "ready" }),
      onAck: (_client, id) => {
        acks.push(id);
      },
    });
    const socket = connect(path);
    socket.setEncoding("utf8");
    let buffer = "";
    const messages: unknown[] = [];
    socket.on("data", (data: string) => {
      buffer += data;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        messages.push(JSON.parse(buffer.slice(0, index)));
        buffer = buffer.slice(index + 1);
      }
    });
    try {
      await once(socket, "connect");
      socket.write(
        JSON.stringify({ type: "subscribe", projects: ["project-a"], events: ["push"] }) + "\n",
      );
      await once(socket, "data");
      server.sendCi("project-b", { type: "ci", id: "wrong" });
      server.sendCi("project-a", { type: "ci", id: "one" });
      server.broadcastPush({ type: "push", id: "two" });
      await once(socket, "data");
      socket.write(JSON.stringify({ type: "ack", id: "one" }) + "\n");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(messages).toEqual([
        { type: "ready" },
        { type: "ci", id: "one" },
        { type: "push", id: "two" },
      ]);
      expect(acks).toEqual(["one"]);
    } finally {
      socket.destroy();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
