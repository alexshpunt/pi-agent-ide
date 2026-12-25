import { PassThrough } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import {
  DapClient,
  DapWaitElapsedError,
} from "#src/plugins/pi-agent-ide-debugger/src/dap-client.ts";
import {
  DebugSessionManager,
  renderDebugSession,
} from "#src/plugins/pi-agent-ide-debugger/src/session-manager.ts";

const STOP_WAIT_MS = 30_000;
const PROGRAM = "/owned/loop.py";
const BREAKPOINT_LINE = 2;

afterEach(() => {
  vi.useRealTimers();
});

/** An adapter that answers every request and reports only the events a test sends. */
function fakeAdapter() {
  const readable = new PassThrough();
  const writable = new PassThrough();
  const requests: string[] = [];
  const awaited = new Map<string, () => void>();
  const send = (message: Readonly<Record<string, unknown>>): void => {
    const body = JSON.stringify({ seq: 0, ...message });
    readable.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };
  const emit = (event: string, body: unknown = {}): void => send({ type: "event", event, body });
  const responses: Readonly<Record<string, unknown>> = {
    setBreakpoints: { breakpoints: [{ id: 1, verified: true, line: BREAKPOINT_LINE }] },
    threads: { threads: [{ id: 1 }] },
    stackTrace: {
      stackFrames: [{ id: 10, name: "main", line: BREAKPOINT_LINE, source: { path: PROGRAM } }],
    },
    scopes: { scopes: [] },
  };
  writable.on("data", (frame: Buffer) => {
    const text = frame.toString("utf8");
    const request = JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)) as {
      seq: number;
      command: string;
    };
    requests.push(request.command);
    send({
      type: "response",
      request_seq: request.seq,
      command: request.command,
      success: true,
      body: responses[request.command],
    });
    if (request.command === "launch") emit("initialized");
    awaited.get(request.command)?.();
  });
  const stop = vi.fn(async () => {});
  const client = DapClient.fromTransport({
    readable,
    writable,
    completion: new Promise<void>(() => {}),
    stop,
  });
  return {
    client,
    requests,
    stop,
    emit,
    disconnect: () => readable.destroy(),
    received: (command: string) =>
      new Promise<void>((resolve) => {
        awaited.set(command, resolve);
      }),
  };
}

function sessionWith(adapter: ReturnType<typeof fakeAdapter>) {
  const manager = new DebugSessionManager(() => ({
    key: "owned",
    readText: async () => "value = 1\nprint(value)\n",
    serverPath: (source) => source,
    resourcePath: (source) => source,
    prepare: async () => ({
      client: adapter.client,
      adapterID: "debugpy",
      request: "launch" as const,
      launch: {},
    }),
  }));
  const session = manager.create({
    adapter: "debugpy",
    program: PROGRAM,
    cwd: "/owned",
    args: [],
  });
  return { manager, session };
}

/** Let the adapter's buffered frames arrive; only timeouts are faked. */
const delivered = () => new Promise<void>((resolve) => setImmediate(resolve));

async function runPastTheWait(
  adapter: ReturnType<typeof fakeAdapter>,
  command: string,
  act: () => Promise<unknown>,
): Promise<void> {
  const sent = adapter.received(command);
  const acting = act();
  const outcome = acting.then(
    () => undefined,
    (error: unknown) => error,
  );
  await sent;
  await delivered();
  await vi.advanceTimersByTimeAsync(STOP_WAIT_MS);
  expect(await outcome).toBeUndefined();
}

test("a program that outlives the start wait stays running until a read finds its stop", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const adapter = fakeAdapter();
  const { manager, session } = sessionWith(adapter);

  await runPastTheWait(adapter, "configurationDone", () => manager.start(session));

  expect(session.status).toBe("running");
  expect(adapter.requests).not.toContain("disconnect");
  expect(adapter.stop).not.toHaveBeenCalled();
  expect(renderDebugSession(session)).toContain("Status: running");

  adapter.emit("stopped", { threadId: 1, reason: "breakpoint" });
  await delivered();
  await manager.refresh(session);

  expect(manager.snapshot(session)).toMatchObject({
    status: "stopped",
    stop: { reason: "breakpoint", frame: { line: BREAKPOINT_LINE } },
  });
  await manager.dispose();
});

test("a continue that outlives the wait leaves the session running and deletable", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const adapter = fakeAdapter();
  const { manager, session } = sessionWith(adapter);
  const configured = adapter.received("configurationDone");
  const starting = manager.start(session);
  await configured;
  adapter.emit("stopped", { threadId: 1, reason: "breakpoint" });
  await starting;

  await runPastTheWait(adapter, "continue", () => manager.command(session, "continue"));

  expect(manager.snapshot(session).status).toBe("running");
  expect(manager.snapshot(session).stop).toBeUndefined();

  await manager.delete(session.source);
  expect(adapter.requests).toContain("disconnect");
  expect(adapter.stop).toHaveBeenCalledOnce();
});

test("a read handles a late source load as the wait would", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const adapter = fakeAdapter();
  const { manager, session } = sessionWith(adapter);
  await manager.addBreakpoint(manager.sourceResource(session), BREAKPOINT_LINE);
  await runPastTheWait(adapter, "configurationDone", () => manager.start(session));
  const bindings = () => adapter.requests.filter((command) => command === "setBreakpoints").length;
  const boundAtStart = bindings();

  adapter.emit("loadedSource", { source: { path: PROGRAM } });
  await delivered();
  await manager.refresh(session);

  expect(bindings()).toBe(boundAtStart + 1);
  expect(session.status).toBe("running");
  await manager.dispose();
});

test("a read ends a running session whose adapter was lost", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const adapter = fakeAdapter();
  const { manager, session } = sessionWith(adapter);
  await runPastTheWait(adapter, "configurationDone", () => manager.start(session));

  // A stop reported just before the loss cannot be inspected any more.
  adapter.emit("stopped", { threadId: 1, reason: "breakpoint" });
  await delivered();
  adapter.disconnect();
  await delivered();
  await manager.refresh(session);

  expect(session).toMatchObject({ status: "terminated", adapterEnded: true });
  expect(manager.snapshot(session).stop).toBeUndefined();
  await manager.delete(session.source);
  expect(manager.get(session.source)).toBeUndefined();
});

test("a program that ended before the adapter was lost is not blamed on the adapter", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const adapter = fakeAdapter();
  const { manager, session } = sessionWith(adapter);
  await runPastTheWait(adapter, "configurationDone", () => manager.start(session));

  adapter.emit("terminated");
  await delivered();
  adapter.disconnect();
  await delivered();
  await manager.refresh(session);

  expect(session.status).toBe("terminated");
  expect(session.adapterEnded).not.toBe(true);
  await manager.dispose();
});

test("a lost adapter during the wait still fails the start", async () => {
  const adapter = fakeAdapter();
  const { manager, session } = sessionWith(adapter);
  const configured = adapter.received("configurationDone");
  const starting = manager.start(session);
  const failed = expect(starting).rejects.not.toBeInstanceOf(DapWaitElapsedError);
  await configured;
  await delivered();
  adapter.disconnect();

  await failed;
  expect(session.status).toBe("configured");
  expect(adapter.stop).toHaveBeenCalled();
  await manager.dispose();
});
