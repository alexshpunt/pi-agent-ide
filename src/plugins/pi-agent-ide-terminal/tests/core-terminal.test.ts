import { expect, test } from "vitest";
import {
  HerdrTerminal,
  type CoreConnection,
  type HerdrCallbacks,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";

test("negotiates paint boundaries and separates replacement paints from live output", async () => {
  let request: Record<string, unknown> | undefined;
  let stream: ((kind: number, payload: Buffer) => void | Promise<void>) | undefined;
  const connection: CoreConnection = {
    close() {},
    async call(method, params) {
      if (method === "terminal.run") {
        request = params;
        return {
          address: "t1",
          channel: 4,
          observer_input: true,
          env_replace: true,
          loss_notifications: true,
          paint_end: true,
          resize_notifications: true,
          input_notifications: true,
        };
      }
      return {};
    },
    send() {},
    onStream(_channel, handler) {
      stream = handler;
      return () => {};
    },
    onDisconnect() {
      return () => {};
    },
  };
  const terminal = await HerdrTerminal.run(connection, {
    parent: "t0",
    argv: ["sh"],
    cwd: "/tmp",
    env: {},
    cols: 80,
    rows: 24,
    label: {
      version: 1,
      session: "session",
      agent: "agent",
      tool: "bash",
      background: false,
      started: "now",
      command: "sh",
      name: null,
    },
  });
  expect(terminal.address).toBe("t1");
  expect(request?.attach).toMatchObject({
    paint_end: true,
    loss_notifications: true,
    resize_notifications: true,
    input_notifications: true,
  });
  const events: string[] = [];
  const callbacks: HerdrCallbacks = {
    paint: (data) => {
      events.push(`paint:${data.toString()}`);
    },
    data: (data) => {
      events.push(`data:${data.toString()}`);
    },
    resize: (cols, rows) => {
      events.push(`resize:${cols}x${rows}`);
    },
    outputLost: () => {
      events.push("lost");
    },
    inputRejected() {},
    inputElsewhere() {
      events.push("input");
    },
    end: (code) => {
      events.push(`end:${code}`);
    },
    disconnect(error) {
      throw error;
    },
  };
  terminal.listen(callbacks);
  if (!stream) throw new Error("Missing stream");
  const deliver = stream;
  await deliver(0, Buffer.from("initial"));
  await deliver(10, Buffer.alloc(0));
  await deliver(0, Buffer.from("before"));
  await deliver(8, Buffer.alloc(0));
  await deliver(3, Buffer.from([80, 0, 24, 0]));
  await deliver(0, Buffer.from("replacement"));
  await deliver(10, Buffer.alloc(0));
  await deliver(0, Buffer.from("after"));
  await deliver(9, Buffer.alloc(0));
  await deliver(2, Buffer.from(JSON.stringify({ reason: "exited", exit_code: 7, signal: null })));
  expect(events).toEqual([
    "paint:initial",
    "data:before",
    "lost",
    "resize:80x24",
    "paint:replacement",
    "data:after",
    "input",
    "end:7",
  ]);
});

test.each(["paint_end", "env_replace", "observer_input", "input_notifications"])(
  "rejects a run when Core does not confirm %s",
  async (missing) => {
    let killed = false;
    const connection: CoreConnection = {
      close() {},
      async call(method) {
        if (method === "terminal.kill") {
          killed = true;
          return {};
        }
        return {
          address: "t1",
          channel: 4,
          observer_input: missing !== "observer_input",
          env_replace: missing !== "env_replace",
          paint_end: missing !== "paint_end",
          loss_notifications: true,
          resize_notifications: true,
          input_notifications: missing !== "input_notifications",
        };
      },
      send() {},
      onStream() {
        return () => {};
      },
      onDisconnect() {
        return () => {};
      },
    };
    await expect(
      HerdrTerminal.run(connection, {
        parent: "t0",
        argv: ["sh"],
        cwd: "/tmp",
        env: {},
        cols: 80,
        rows: 24,
        label: {
          version: 1,
          session: "session",
          agent: "agent",
          tool: "bash",
          background: false,
          started: "now",
          command: "sh",
          name: null,
        },
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(killed).toBe(true);
  },
);
test("remote Core inherits its own environment rather than the local agent environment", async () => {
  let request: Record<string, unknown> | undefined;
  const connection: CoreConnection = {
    close() {},
    async call(_method, params) {
      request = params;
      return {
        address: "remote/t1",
        channel: 4,
        observer_input: true,
        loss_notifications: true,
        paint_end: true,
        resize_notifications: true,
        input_notifications: true,
      };
    },
    send() {},
    onStream() {
      return () => {};
    },
    onDisconnect() {
      return () => {};
    },
  };
  await HerdrTerminal.run(connection, {
    parent: "t0",
    on: "remote",
    argv: ["sh"],
    cwd: "/work",
    env: { SECRET: "local" },
    cols: 80,
    rows: 24,
    label: {
      version: 1,
      session: "session",
      agent: "agent",
      tool: "bash",
      background: false,
      started: "now",
      command: "sh",
      name: null,
    },
  });
  expect(request?.on).toBe("remote");
  expect(request?.caller).toBe("t0");
  expect(request).not.toHaveProperty("parent");
  expect(request).not.toHaveProperty("env");
  expect(request).not.toHaveProperty("env_replace");
});
