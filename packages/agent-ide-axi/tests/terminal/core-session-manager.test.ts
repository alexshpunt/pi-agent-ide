import { afterEach, expect, test } from "vitest";
import type {
  CoreBackend,
  CoreConnection,
  CoreRunOptions,
  HerdrCallbacks,
  HerdrShellLabel,
} from "#src/terminal/core-terminal.ts";
import { TerminalSessionManager } from "#src/terminal/session-manager.ts";
import { resolveShellProfile } from "#src/terminal/shell-profile.ts";
import { SshBackendRegistry } from "#src/backend/registry.ts";
import { CoreRpcError } from "#src/terminal/herdr-framed-client.ts";
import { CoreCapabilityMismatch } from "#src/terminal/core-terminal.ts";

const oldParent = process.env.HC_TERMINAL_ID;
afterEach(() => {
  if (oldParent === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = oldParent;
});

test.each([0, 124, 137])(
  "core shell keeps output, labels, resize, input and completion for exit %i",
  async (exitCode) => {
    process.env.HC_TERMINAL_ID = "t1";
    let callbacks: HerdrCallbacks | undefined;
    const labels: HerdrShellLabel[] = [];
    const writes: string[] = [];
    const coreProcess = {
      close() {},
      listen: (cb: HerdrCallbacks) => {
        callbacks = cb;
      },
      write: (data: string) => {
        writes.push(data);
      },
      updateLabel: async (label: HerdrShellLabel) => {
        labels.push(label);
      },
      stop: async () => {
        callbacks?.end(0, null, "exited");
      },
    };
    let runOptions: CoreRunOptions | undefined;
    const connection: CoreConnection = {
      close() {},
      async call() {
        return {};
      },
      send() {},
      onStream() {
        return () => {};
      },
      onDisconnect() {
        return () => {};
      },
    };
    const backend: CoreBackend = {
      async connect() {
        return connection;
      },
      async run(_client, options) {
        runOptions = options;
        return coreProcess;
      },
    };
    const manager = new TerminalSessionManager(() => "123456abcdef", backend);
    const command = "echo hello";
    const session = await manager.startCore({
      origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
      command,
      name: "old",
      background: false,
      cwd: "/tmp",
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
      tool: "bash",
      cols: 40,
      rows: 5,
    });
    expect(session).toBeDefined();
    if (!session || !callbacks) throw new Error("missing stream");
    const stream: HerdrCallbacks = callbacks;
    expect(runOptions?.label).toMatchObject({
      session: "123456abcdef",
      agent: "agent",
      tool: "bash",
      name: "old",
      command,
      background: false,
    });
    await stream.paint(Buffer.from("paint"));
    await stream.data(Buffer.from("live\r\n"));
    await session.screenReady;
    expect(session.output).toContain("live");
    expect(session.output).not.toContain("paint");
    expect(manager.screenTail(session).join(" ")).toContain("paintlive");
    stream.resize(30, 4);
    await stream.paint(Buffer.from("\u001b[2J\u001b[Hnew"));
    await session.screenReady;
    expect(session.cols).toBe(30);
    expect(session.rows).toBe(4);
    expect(manager.screenTail(session).join(" ")).toContain("new");
    await manager.write(session.source, "input");
    expect(writes).toEqual(["input"]);
    const foreground = await manager.waitForForeground(session.source, { timeoutMs: 1 });
    expect(foreground.reason).toBe("timeout");
    await Promise.resolve();
    expect(labels.at(-1)).toMatchObject({ number: session.number, background: true });
    const lengthBeforeLoss = session.output.length;
    stream.outputLost();
    expect(session.output.length).toBeGreaterThan(lengthBeforeLoss);
    stream.end(exitCode, null, "exited");
    const completed = await manager.wait(session.source);
    expect(completed.status).toBe(exitCode === 0 ? "completed" : "failed");
    expect(completed.completionReason).toBe(exitCode === 0 ? undefined : "timeout");
    await manager.delete(session.source);
    await manager.dispose();
  },
);

test.each([
  { input: true, code: 0, signal: null, stopped: false },
  { input: true, code: 130, signal: null, stopped: true },
  { input: true, code: null, signal: 15, stopped: true },
  { input: true, code: 137, signal: null, stopped: false },
  { input: false, code: 130, signal: null, stopped: false },
])(
  "records external input and classifies interruption: %o",
  async ({ input, code, signal, stopped }) => {
    process.env.HC_TERMINAL_ID = "t1";
    let callbacks!: HerdrCallbacks;
    const connection: CoreConnection = {
      close() {},
      async call() {
        return {};
      },
      send() {},
      onStream() {
        return () => {};
      },
      onDisconnect() {
        return () => {};
      },
    };
    const manager = new TerminalSessionManager(undefined, {
      async connect() {
        return connection;
      },
      async run() {
        return {
          close() {},
          listen(cb) {
            callbacks = cb;
          },
          write() {},
          async updateLabel() {},
          async stop() {
            callbacks.end(143, null, "killed");
          },
        };
      },
    });
    const session = await manager.startCore({
      origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
      command: "fixture",
      background: true,
      cwd: "/tmp",
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
      tool: "bash",
    });
    if (!session) throw new Error("missing session");
    let completions = 0;
    manager.onDidComplete(() => {
      completions++;
    });
    if (input) callbacks.inputElsewhere();
    expect(manager.snapshot(session).userInput).toBe(input ? true : undefined);
    callbacks.end(code, signal, "exited");
    expect(manager.snapshot(session).stoppedByUser).toBe(stopped ? true : undefined);
    expect(completions).toBe(1);
    await manager.delete(session.source);
    await manager.dispose();
  },
);

test("an agent stop after user input is not attributed to the user", async () => {
  process.env.HC_TERMINAL_ID = "t1";
  let callbacks!: HerdrCallbacks;
  const connection: CoreConnection = {
    close() {},
    async call() {
      return {};
    },
    send() {},
    onStream() {
      return () => {};
    },
    onDisconnect() {
      return () => {};
    },
  };
  const manager = new TerminalSessionManager(undefined, {
    async connect() {
      return connection;
    },
    async run() {
      return {
        close() {},
        listen(cb) {
          callbacks = cb;
        },
        write() {},
        async updateLabel() {},
        async stop() {
          callbacks.end(143, null, "killed");
        },
      };
    },
  });
  const session = await manager.startCore({
    origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
    command: "fixture",
    background: true,
    cwd: "/tmp",
    shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    tool: "bash",
  });
  if (!session) throw new Error("missing session");
  callbacks.inputElsewhere();
  await manager.stop(session.source);
  expect(manager.snapshot(session).stoppedByUser).toBeUndefined();
  await manager.delete(session.source);
  await manager.dispose();
});

test("a lost Core connection does not claim that a user stop succeeded", async () => {
  process.env.HC_TERMINAL_ID = "t1";
  let callbacks!: HerdrCallbacks;
  const connection: CoreConnection = {
    close() {},
    async call() {
      return {};
    },
    send() {},
    onStream() {
      return () => {};
    },
    onDisconnect() {
      return () => {};
    },
  };
  const manager = new TerminalSessionManager(undefined, {
    async connect() {
      return connection;
    },
    async run() {
      return {
        close() {},
        listen(cb) {
          callbacks = cb;
        },
        write() {},
        async updateLabel() {},
        async stop() {
          callbacks.disconnect(new Error("connection lost"));
        },
      };
    },
  });
  const session = await manager.startCore({
    origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
    command: "fixture",
    background: true,
    cwd: "/tmp",
    shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    tool: "bash",
  });
  if (!session) throw new Error("missing session");
  await manager.stop(session.source, "stopped", true);
  expect(manager.snapshot(session)).toMatchObject({ status: "lost" });
  expect(manager.snapshot(session).stoppedByUser).toBeUndefined();
  await manager.delete(session.source);
  await manager.dispose();
});
test("uncertain run is a failed session, never a fallback", async () => {
  process.env.HC_TERMINAL_ID = "t1";
  let closed = false;
  const connection: CoreConnection = {
    close() {
      closed = true;
    },
    async call() {
      return {};
    },
    send() {},
    onStream() {
      return () => {};
    },
    onDisconnect() {
      return () => {};
    },
  };
  const backend: CoreBackend = {
    async connect() {
      return connection;
    },
    async run() {
      throw new Error("connection lost after run");
    },
  };
  const manager = new TerminalSessionManager(undefined, backend);
  const session = await manager.startCore({
    origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
    command: "true",
    background: false,
    cwd: "/tmp",
    shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    tool: "bash",
  });
  expect(session?.status).toBe("failed");
  expect(closed).toBe(true);
  if (session) await manager.delete(session.source);
  await manager.dispose();
});

test("unsupported core falls back before reserving a shell", async () => {
  process.env.HC_TERMINAL_ID = "t1";
  let ran = false;
  const backend: CoreBackend = {
    async connect() {
      return undefined;
    },
    async run() {
      ran = true;
      throw new Error("must not run");
    },
  };
  const manager = new TerminalSessionManager(undefined, backend);
  expect(
    await manager.startCore({
      origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
      command: "true",
      background: false,
      cwd: "/tmp",
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
      tool: "bash",
    }),
  ).toBeUndefined();
  expect(manager.list()).toEqual([]);
  expect(ran).toBe(false);
  await manager.dispose();
});
test("remote Windows Core receives a native working directory", async () => {
  process.env.HC_TERMINAL_ID = "t1";
  const remote = new SshBackendRegistry([
    { id: "win", host: "win", workspace: "C:/Users/test", os: "windows" },
  ]).resolve("ssh://win/C:/Users/test");
  if (!remote) throw new Error("Invalid Windows fixture");
  let received: CoreRunOptions | undefined;
  let callbacks: HerdrCallbacks | undefined;
  const connection: CoreConnection = {
    close() {},
    async call() {
      return {
        machines: [
          {
            name: "win",
            target: "win",
            via: false,
            features: [
              "run_attach",
              "observer_input",
              "loss_notifications",
              "paint_end",
              "resize_notifications",
              "input_notifications",
            ],
          },
        ],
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
  const manager = new TerminalSessionManager(undefined, {
    async connect() {
      return connection;
    },
    async run(_client, options) {
      received = options;
      return {
        address: "win/t123",
        close() {},
        listen(value) {
          callbacks = value;
        },
        write() {},
        async stop() {
          callbacks?.end(0, null, "exited");
        },
        async updateLabel() {},
      };
    },
  });
  const { session } = await manager.startRemoteCore({
    origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
    command: "exit",
    background: false,
    remote,
    tool: "powershell",
  });
  expect(received?.cwd).toBe("C:\\Users\\test");
  expect(session?.cwd).toBe("ssh://win/C:/Users/test");
  expect(session && manager.snapshot(session).herdrTerminal).toBe("win/t123");
  if (session) await manager.delete(session.source);
  await manager.dispose();
});

test("a command starts without Core when the terminal of this process is gone", async () => {
  process.env.HC_TERMINAL_ID = "t1";
  let closes = 0;
  const connection: CoreConnection = {
    close() {
      closes++;
    },
    async call() {
      return {};
    },
    send() {},
    onStream() {
      return () => {};
    },
    onDisconnect() {
      return () => {};
    },
  };
  const manager = new TerminalSessionManager(undefined, {
    async connect() {
      return connection;
    },
    async run() {
      throw new CoreRpcError('no terminal "t1"', "not_found");
    },
  });
  const session = await manager.startCore({
    origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
    command: "true",
    name: "named",
    background: false,
    cwd: process.cwd(),
    shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    tool: "bash",
  });
  expect(session).toBeUndefined();
  expect(closes).toBe(1);
  expect(manager.list()).toEqual([]);
  expect(manager.nameProblem("named")).toBeUndefined();
  await manager.dispose();
});

test("dispose completes when an in-flight remote start safely falls back", async () => {
  process.env.HC_TERMINAL_ID = "t1";
  const remote = new SshBackendRegistry([{ id: "box", host: "box", workspace: "/work" }]).resolve(
    "ssh://box/work",
  );
  if (!remote) throw new Error("Invalid SSH fixture");
  let rejectRun!: (error: Error) => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const connection: CoreConnection = {
    close() {},
    async call() {
      return {
        machines: [
          {
            name: "box",
            target: "box",
            via: false,
            features: [
              "run_attach",
              "observer_input",
              "loss_notifications",
              "paint_end",
              "resize_notifications",
              "input_notifications",
            ],
          },
        ],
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
  const manager = new TerminalSessionManager(undefined, {
    async connect() {
      return connection;
    },
    async run() {
      started();
      return await new Promise((_resolve, reject) => {
        rejectRun = reject;
      });
    },
  });
  const start = manager.startRemoteCore({
    origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
    command: "true",
    background: false,
    remote,
    tool: "bash",
  });
  await ready;
  const disposal = manager.dispose();
  rejectRun(new CoreRpcError("old", "needs_update"));
  expect((await start).session).toBeUndefined();
  await disposal;
});
test.each(["needs_update", "uncertain", "mismatch"])(
  "remote run handles %s without duplicate execution",
  async (outcome) => {
    process.env.HC_TERMINAL_ID = "t1";
    const remote = new SshBackendRegistry([
      { id: "box", host: "alice@box", workspace: "/work" },
    ]).resolve("ssh://box/work");
    if (!remote) throw new Error("Invalid SSH fixture");
    let runs = 0;
    let closes = 0;
    const connection: CoreConnection = {
      close() {
        closes++;
      },
      async call() {
        return {
          machines: [
            {
              name: "other-name",
              target: "alice@box",
              via: false,
              features: [
                "run_attach",
                "observer_input",
                "loss_notifications",
                "paint_end",
                "resize_notifications",
                "input_notifications",
              ],
            },
          ],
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
    const backend: CoreBackend = {
      async connect() {
        return connection;
      },
      async run(_client, options) {
        runs++;
        expect(options.on).toBe("other-name");
        expect(options.cwd).toBe("/work");
        if (outcome === "needs_update") throw new CoreRpcError("old", "needs_update");
        if (outcome === "mismatch") throw new CoreCapabilityMismatch("unsafe");
        throw new Error("connection lost");
      },
    };
    const manager = new TerminalSessionManager(undefined, backend);
    const options = {
      origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
      command: "true",
      name: "named",
      background: false,
      remote,
      tool: "bash" as const,
    };
    const result = await manager.startRemoteCore(options);
    expect(runs).toBe(1);
    expect(closes).toBe(1);
    if (outcome === "needs_update") {
      expect(result.session).toBeUndefined();
      expect(result.notice).toBeDefined();
      expect(manager.list()).toEqual([]);
      expect(manager.nameProblem("named")).toBeUndefined();
    } else {
      expect(result.session?.status).toBe("failed");
      expect(result.session?.cwd).toBe("ssh://box/work");
      if (outcome === "mismatch") {
        const next = await manager.startRemoteCore(options);
        expect(next.session).toBeUndefined();
        expect(next.notice).toBeDefined();
        expect(runs).toBe(1);
        expect((await manager.startRemoteCore(options)).notice).toBeUndefined();
      }
      if (result.session) await manager.delete(result.session.source);
    }
    await manager.dispose();
  },
);

test("remote fallback notices and capability disablement are scoped to each Pi session", async () => {
  process.env.HC_TERMINAL_ID = "t1";
  const remote = new SshBackendRegistry([{ id: "box", host: "box", workspace: "/work" }]).resolve(
    "ssh://box/work",
  );
  if (!remote) throw new Error("Invalid SSH fixture");
  let runs = 0;
  const connection: CoreConnection = {
    close() {},
    async call() {
      return {
        machines: [
          {
            name: "box",
            target: "box",
            via: false,
            features: [
              "run_attach",
              "observer_input",
              "loss_notifications",
              "paint_end",
              "resize_notifications",
              "input_notifications",
            ],
          },
        ],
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
  const manager = new TerminalSessionManager(undefined, {
    async connect() {
      return connection;
    },
    async run() {
      runs++;
      throw new CoreCapabilityMismatch("fixture");
    },
  });
  const options = {
    origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "first" },
    command: "true",
    background: false,
    remote,
    tool: "bash" as const,
  };
  const first = await manager.startRemoteCore(options);
  expect(first.session?.status).toBe("failed");
  expect((await manager.startRemoteCore(options)).notice).toBeDefined();
  expect((await manager.startRemoteCore(options)).notice).toBeUndefined();
  const secondOptions = { ...options, origin: { ...options.origin, sessionId: "second" } };
  const second = await manager.startRemoteCore(secondOptions);
  expect(second.session?.status).toBe("failed");
  expect(runs).toBe(2);
  expect((await manager.startRemoteCore(secondOptions)).notice).toBeDefined();
  if (first.session) await manager.delete(first.session.source);
  if (second.session) await manager.delete(second.session.source);
  await manager.dispose();
});
