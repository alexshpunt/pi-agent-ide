import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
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
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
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
