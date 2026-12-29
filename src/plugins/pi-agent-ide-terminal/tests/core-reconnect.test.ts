import { Terminal } from "@xterm/headless";
import { afterEach, beforeEach, expect, test } from "vitest";
import type {
  CoreBackend,
  CoreConnection,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";
import { HerdrTerminal } from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";
import {
  CoreConnectionLost,
  CoreRpcError,
} from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";

const DATA = 0;
const CLOSE = 2;
const PAINT_END = 10;
const COLS = 40;
const ROWS = 6;

interface FakeClient {
  stream?: (kind: number, payload: Buffer) => void | Promise<void>;
  lost?: (error: Error) => void;
}

/** A Core with one terminal, which runs on while Core is away. */
class FakeCore implements CoreBackend {
  up = true;
  text = "";
  exit: number | undefined;
  readonly input: string[] = [];
  kills = 0;
  readonly #clients = new Set<FakeClient>();

  async connect(): Promise<CoreConnection | undefined> {
    if (!this.up) return undefined;
    const client: FakeClient = {};
    this.#clients.add(client);
    return {
      close: () => this.#clients.delete(client),
      send: (_channel, _kind, payload) => {
        this.input.push(payload?.toString() ?? "");
      },
      onStream: (_channel, handler) => {
        client.stream = handler;
        void this.#paint(handler);
        return () => {};
      },
      onDisconnect: (listener) => {
        client.lost = listener;
        return () => {};
      },
      call: async (method) => {
        if (!this.up) throw new CoreConnectionLost("away");
        if (method === "terminal.run")
          return {
            address: "t2",
            channel: 1,
            observer_input: true,
            env_replace: true,
            loss_notifications: true,
            paint_end: true,
            resize_notifications: true,
            input_notifications: true,
          };
        if (method === "terminal.attach") {
          if (this.exit !== undefined) throw new CoreRpcError("finished", "finished");
          return {
            channel: 1,
            observer_input: true,
            loss_notifications: true,
            paint_end: true,
            resize_notifications: true,
            input_notifications: true,
          };
        }
        if (method === "terminal.get")
          return {
            address: "t2",
            parent: "t1",
            state: "finished",
            labels: {},
            cwd: "/tmp",
            cols: COLS,
            rows: ROWS,
            exit_code: this.exit,
          };
        if (method === "terminal.read")
          return { text: this.text.replaceAll("\r\n", "\n").trimEnd() };
        if (method === "terminal.kill") {
          this.kills++;
          this.end(143);
        }
        return {};
      },
    };
  }

  run: CoreBackend["run"] = (client, options) => HerdrTerminal.run(client, options);

  async #paint(stream: (kind: number, payload: Buffer) => void | Promise<void>): Promise<void> {
    await stream(DATA, Buffer.from(this.text));
    await stream(PAINT_END, Buffer.alloc(0));
  }

  print(text: string): void {
    this.text += text;
    for (const { stream } of this.#clients) void stream?.(DATA, Buffer.from(text));
  }

  end(code: number): void {
    this.exit = code;
    const payload = Buffer.from(
      JSON.stringify({ reason: "exited", exit_code: code, signal: null }),
    );
    for (const { stream } of this.#clients) void stream?.(CLOSE, payload);
  }

  stop(): void {
    this.up = false;
    const clients = [...this.#clients];
    this.#clients.clear();
    for (const { lost } of clients) lost?.(new CoreConnectionLost("Core connection ended"));
  }
}

const oldParent = process.env.HC_TERMINAL_ID;
let core: FakeCore;
let manager: TerminalSessionManager;
beforeEach(() => {
  process.env.HC_TERMINAL_ID = "t1";
  core = new FakeCore();
  manager = new TerminalSessionManager(undefined, core);
});
afterEach(async () => {
  await manager.dispose();
  if (oldParent === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = oldParent;
});

async function start() {
  const session = await manager.startCore({
    origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
    command: "fixture",
    background: true,
    cwd: "/tmp",
    shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    tool: "bash",
    cols: COLS,
    rows: ROWS,
  });
  if (!session) throw new Error("missing session");
  await new Promise((resolve) => setTimeout(resolve, 20));
  return session;
}
const plain = (text: string) => text.replaceAll("\r", "");
const lines = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `line ${from + index}\r\n`).join("");
async function screenOf(text: string): Promise<string[]> {
  const terminal = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  await new Promise<void>((resolve) => terminal.write(text, resolve));
  const { active } = terminal.buffer;
  return Array.from(
    { length: ROWS },
    (_, row) => active.getLine(active.baseY + row)?.translateToString(true) ?? "",
  );
}

test.each([
  ["nothing", lines(1, 3), ""],
  ["a few lines", lines(1, 3), lines(4, 5)],
  ["more than a screen", lines(1, 20), lines(21, 60)],
  ["the rest of a line", `${lines(1, 9)}half`, ` and half\r\n${lines(10, 11)}`],
  ["only the end of a line", "prompt", "\r\n"],
  ["a line longer than the screen", lines(1, 2), `${"x".repeat(COLS * 2 + 5)}\r\nafter\r\n`],
  ["the same line again", "tick\r\n".repeat(12), "tick\r\n".repeat(9)],
])("a restart of Core keeps the terminal and its output: %s", async (_name, before, missed) => {
  const session = await start();
  core.print(before);
  core.stop();
  core.print(missed);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(manager.snapshot(session).status).toBe("running");
  core.up = true;
  await expect.poll(() => session.core?.reconnecting).toBeUndefined();
  core.print("later\r\n");
  await expect.poll(() => plain(session.output)).toBe(plain(`${before}${missed}later\n`));
  await expect.poll(() => manager.screenLines(session.source)).toEqual(await screenOf(core.text));
  core.end(0);
  await session.completion;
  expect(manager.snapshot(session)).toMatchObject({ status: "completed", exitCode: 0 });
});

test("a command that ends while Core is away gives its exit code and its last output", async () => {
  const session = await start();
  core.print(lines(1, 10));
  core.stop();
  core.print(lines(11, 12));
  core.exit = 3;
  core.up = true;
  await session.completion;
  expect(manager.snapshot(session)).toMatchObject({ status: "failed", exitCode: 3 });
  expect(plain(session.output).trimEnd()).toBe(plain(lines(1, 12)).trimEnd());
});

test("output that Core no longer has is marked as lost", async () => {
  const session = await start();
  core.print(lines(1, 20));
  core.stop();
  core.text = lines(500, 520);
  core.up = true;
  await expect.poll(() => session.core?.reconnecting).toBeUndefined();
  expect(session.output).toContain("output was lost");
  expect(plain(session.output)).toContain(plain(lines(500, 520)));
});

test("input waits for the connection", async () => {
  const session = await start();
  core.stop();
  const written = manager.write(session.source, "answer\n");
  core.up = true;
  await written;
  expect(core.input).toContain("answer\n");
});

test("a stop waits for the connection", async () => {
  const session = await start();
  core.stop();
  const stopped = manager.stop(session.source);
  core.up = true;
  await stopped;
  expect(core.kills).toBe(1);
  expect(manager.snapshot(session).status).toBe("stopped");
});

test("Pi exits while Core is away", async () => {
  const session = await start();
  core.stop();
  const started = Date.now();
  await manager.dispose();
  expect(manager.snapshot(session).status).toBe("lost");
  expect(Date.now() - started).toBeLessThan(2_000);
});
