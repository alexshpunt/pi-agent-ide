import { afterEach, expect, test } from "vitest";
import type {
  CoreBackend,
  CoreConnection,
  CoreRunOptions,
  HerdrCallbacks,
  HerdrShellLabel,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";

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
    manager.rename(session.source, "renamed");
    await Promise.resolve();
    expect(labels.at(-1)).toMatchObject({ name: "renamed" });
    const foreground = await manager.waitForForeground(session.source, { timeoutMs: 1 });
    expect(foreground.reason).toBe("timeout");
    await Promise.resolve();
    expect(labels.at(-1)).toMatchObject({ name: "renamed", background: true });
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
