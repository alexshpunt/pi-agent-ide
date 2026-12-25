import { execFileSync } from "node:child_process";
import net from "node:net";

import { afterEach, expect, test } from "vitest";

import { DapClient } from "#src/plugins/pi-agent-ide-debugger/src/dap-client.ts";

import { PassThrough, Writable } from "node:stream";

test("an owned DAP stream reports transport loss and stops its owner exactly once", async () => {
  const readable = new PassThrough();
  const writable = new PassThrough();
  let fail: (error: Error) => void = () => {};
  const completion = new Promise<void>((_resolve, reject) => {
    fail = reject;
  });
  let stops = 0;
  const client = DapClient.fromTransport({
    readable,
    writable,
    completion,
    stop: () => {
      stops += 1;
      return Promise.resolve();
    },
  });
  const request = client.request("stackTrace", { threadId: 1 });
  fail(new Error("TRANSPORT_FAILED"));
  await expect(request).rejects.toThrow("TRANSPORT_FAILED");
  await expect(client.waitForEvent("terminated", 10)).rejects.toThrow("TRANSPORT_FAILED");
  await client.dispose();
  await client.dispose();
  expect(stops).toBe(1);
});
test("a failed owned stream write rejects the DAP request instead of waiting for a reply", async () => {
  const readable = new PassThrough();
  const writable = new Writable({
    write(_chunk, _encoding, callback) {
      callback(new Error("INPUT_CLOSED"));
    },
  });
  writable.on("error", () => {});
  const client = DapClient.fromTransport({
    readable,
    writable,
    completion: new Promise<void>(() => {}),
    stop: () => Promise.resolve(),
  });
  try {
    await expect(client.request("continue", { threadId: 1 }, { timeoutMs: 30 })).rejects.toThrow(
      "INPUT_CLOSED",
    );
  } finally {
    await client.dispose();
  }
});
// An adapter that shares Pi's session can give the terminal to its debuggee, which stops Pi.
test.skipIf(process.platform === "win32")(
  "a stdio adapter runs outside the process group and terminal of its host",
  async () => {
    const adapter = `
      const body = JSON.stringify({ seq: 1, type: "event", event: "pid", body: process.pid });
      process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
      process.stdin.resume();
    `;
    const client = DapClient.start(process.execPath, ["-e", adapter], process.cwd());
    try {
      const pid = String((await client.waitForEvent("pid", 5_000)).body);
      // Node gives a child its own process group only together with its own session.
      const group = execFileSync("ps", ["-o", "pgid=", "-p", pid], { encoding: "utf8" });
      expect(group.trim()).toBe(pid);
    } finally {
      client.close();
    }
  },
);
const servers: net.Server[] = [];
const clients: DapClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  for (const server of servers.splice(0)) server.close();
});

async function silentClient(): Promise<DapClient> {
  const server = net.createServer(() => {});
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing test port");
  const client = await DapClient.connect(address.port);
  clients.push(client);
  return client;
}

test("an adopted DAP socket exposes events immediately without consuming them", async () => {
  let resolveAdapterSocket: ((socket: net.Socket) => void) | undefined;
  const adapterSocket = new Promise<net.Socket>((resolve) => {
    resolveAdapterSocket = resolve;
  });
  const server = net.createServer((socket) => resolveAdapterSocket?.(socket));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing test port");
  const socket = net.createConnection({ port: address.port, host: "127.0.0.1" });
  await new Promise<void>((resolve) => socket.once("connect", resolve));
  const client = DapClient.fromSocket(socket, 2);
  clients.push(client);
  const observed = new Promise<string>((resolve) => {
    client.onEvent((event) => resolve(event.event));
  });
  const message = JSON.stringify({
    seq: 0,
    type: "event",
    event: "custom",
    body: { reason: "writeToStdin", text: "n" },
  });
  (await adapterSocket).write(
    `Content-Length: ${Buffer.byteLength(message, "utf8")}\r\n\r\n${message}`,
  );

  await expect(observed).resolves.toBe("custom");
  await expect(client.waitForEvent("custom")).resolves.toMatchObject({ event: "custom" });
});
test("an in-flight DAP request can be aborted", async () => {
  const client = await silentClient();
  const controller = new AbortController();
  const request = client.request("continue", {}, { signal: controller.signal });

  controller.abort();

  await expect(request).rejects.toThrow(/aborted/u);
});

test("duplicate stopped events are ignored until execution continues", async () => {
  let acceptAdapter: (socket: net.Socket) => void = () => {};
  const adapterConnected = new Promise<net.Socket>((resolve) => {
    acceptAdapter = resolve;
  });
  const server = net.createServer(acceptAdapter);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing test port");
  const client = await DapClient.connect(address.port);
  clients.push(client);
  const adapterSocket = await adapterConnected;

  const stopped = { seq: 1, type: "event", event: "stopped", body: { threadId: 1 } };
  adapterSocket.write(frame(stopped));
  await expect(client.waitForEvent("stopped")).resolves.toMatchObject(stopped);

  adapterSocket.write(frame({ ...stopped, seq: 2 }));
  adapterSocket.write(frame({ seq: 3, type: "event", event: "continued" }));
  await expect(client.waitForAnyEvent(["stopped", "continued"])).resolves.toMatchObject({
    event: "continued",
  });

  adapterSocket.write(frame({ ...stopped, seq: 4 }));
  await expect(client.waitForEvent("stopped")).resolves.toMatchObject({ event: "stopped" });
});

test("an execution request allows an identical stopped event without continued", async () => {
  let acceptAdapter: (socket: net.Socket) => void = () => {};
  const adapterConnected = new Promise<net.Socket>((resolve) => {
    acceptAdapter = resolve;
  });
  const server = net.createServer(acceptAdapter);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing test port");
  const client = await DapClient.connect(address.port);
  clients.push(client);
  const adapterSocket = await adapterConnected;

  const stopped = { seq: 1, type: "event", event: "stopped", body: { threadId: 1 } };
  adapterSocket.write(frame(stopped));
  await expect(client.waitForEvent("stopped")).resolves.toMatchObject(stopped);

  const request = client.request("continue", { threadId: 1 });
  const requestMessage = await readMessage(adapterSocket);
  adapterSocket.write(
    frame({ seq: 2, type: "response", request_seq: requestMessage.seq, success: true }),
  );
  adapterSocket.write(frame({ ...stopped, seq: 3 }));

  await expect(request).resolves.toBeUndefined();
  await expect(client.waitForEvent("stopped")).resolves.toMatchObject({ event: "stopped" });
});

async function connectedAdapter(): Promise<{ client: DapClient; adapter: net.Socket }> {
  let acceptAdapter: (socket: net.Socket) => void = () => {};
  const connected = new Promise<net.Socket>((resolve) => {
    acceptAdapter = resolve;
  });
  const server = net.createServer(acceptAdapter);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing test port");
  const client = await DapClient.connect(address.port);
  clients.push(client);
  return { client, adapter: await connected };
}

test("sustained output reaches listeners without retaining output or evicting control events", async () => {
  const { client, adapter } = await connectedAdapter();
  let outputCount = 0;
  const received = new Promise<void>((resolve) => {
    client.onEvent((event) => {
      if (event.event === "output") outputCount++;
      if (event.event === "breakpoint") resolve();
    });
  });
  const controlEvents = [
    "initialized",
    "stopped",
    "continued",
    "exited",
    "terminated",
    "loadedSource",
    "custom",
  ];
  for (const [seq, event] of controlEvents.entries()) {
    adapter.write(frame({ seq, type: "event", event }));
  }
  for (let seq = 0; seq < 2_000; seq++) {
    adapter.write(
      frame({ seq, type: "event", event: "output", body: { output: "x".repeat(1024) } }),
    );
  }
  adapter.write(frame({ seq: 3_000, type: "event", event: "breakpoint" }));
  await received;

  expect(outputCount).toBe(2_000);
  await expect(client.waitForEvent("output", 10)).rejects.toThrow(/Timed out/u);
  for (const event of [...controlEvents, "breakpoint"]) {
    await expect(client.waitForEvent(event, 10)).resolves.toMatchObject({ event });
  }
});

test("control event overflow retains the newest 128 events in order", async () => {
  const { client, adapter } = await connectedAdapter();
  const received = new Promise<void>((resolve) => {
    client.onEvent((event) => {
      if (event.seq === 255) resolve();
    });
  });
  for (let seq = 0; seq < 256; seq++) {
    adapter.write(frame({ seq, type: "event", event: "custom" }));
  }
  await received;

  for (let seq = 128; seq < 256; seq++) {
    await expect(client.waitForEvent("custom", 10)).resolves.toMatchObject({ seq });
  }
  await expect(client.waitForEvent("custom", 10)).rejects.toThrow(/Timed out/u);
});

test("non-replayable events still reach active waiters and listeners", async () => {
  const { client, adapter } = await connectedAdapter();
  const observed: string[] = [];
  client.onEvent((event) => observed.push(event.event));
  const waiting = client.waitForEvent("output", 1_000);
  adapter.write(frame({ seq: 1, type: "event", event: "output", body: { output: "hello" } }));
  await expect(waiting).resolves.toMatchObject({ body: { output: "hello" } });
  expect(observed).toEqual(["output"]);

  const received = new Promise<void>((resolve) => {
    client.onEvent((event) => {
      if (event.event === "adapterNoise") resolve();
    });
  });
  adapter.write(frame({ seq: 2, type: "event", event: "adapterNoise" }));
  await received;
  await expect(client.waitForEvent("adapterNoise", 10)).rejects.toThrow(/Timed out/u);
});
async function readMessage(socket: net.Socket): Promise<{ readonly seq: number }> {
  return new Promise((resolve) => {
    socket.once("data", (chunk: Buffer) => {
      const separator = chunk.indexOf("\r\n\r\n");
      resolve(JSON.parse(chunk.subarray(separator + 4).toString("utf8")) as { seq: number });
    });
  });
}

function frame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}
test("waiting for a debugger stop can be aborted", async () => {
  const client = await silentClient();
  const controller = new AbortController();
  const waiting = client.waitForAnyEvent(["stopped", "terminated"], 10_000, controller.signal);

  controller.abort();

  await expect(waiting).rejects.toThrow(/aborted/u);
});

test.each([
  ["repeats the summary", "Failed to launch: {reason}"],
  ["differs from the summary", "{reason}"],
])("a failed request reports the adapter's detail when it %s", async (_case, format) => {
  const { client, adapter } = await connectedAdapter();
  const request = client.request("launch", {});
  const rejected = request.then(
    () => "resolved",
    (error: unknown) => String(error),
  );
  const { seq } = await readMessage(adapter);

  adapter.write(
    frame({
      seq: 1,
      type: "response",
      request_seq: seq,
      success: false,
      command: "launch",
      message: "Failed to launch",
      body: { error: { id: 3000, format, variables: { reason: "Delve is too old" } } },
    }),
  );

  const failure = await rejected;
  expect(failure).toContain("Delve is too old");
  expect(failure.split("Failed to launch")).toHaveLength(2);
});
