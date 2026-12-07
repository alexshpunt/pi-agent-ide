import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  BRIDGE_VERSION,
  type BridgeItem,
} from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";
import { TerminalBridge } from "#src/plugins/pi-agent-ide-terminal/src/bridge/terminal-bridge.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";

/**
 * Terminal bridge v1 as the plugin implements it, against a real session manager and a real
 * socket. The broker's side of the same contract is held by pi-stereo-view's
 * test/terminal-bridge-hub.test.ts. The contract is written down in pierdr's
 * docs/background-terminals/terminal-bridge-v1.md; a change here that is not additive is a new
 * protocol version.
 */

const REQUIRED_ITEM_FIELDS = [
  "background",
  "command",
  "cwd",
  "id",
  "shell",
  "size",
  "source",
  "startedAt",
  "status",
  "tail",
];
const OPTIONAL_ITEM_FIELDS = [
  "clipped",
  "endedAt",
  "exitCode",
  "family",
  "name",
  "origin",
  "signal",
];

/** Any record on the wire, read loosely so the test checks the JSON, not the plugin's types. */
interface Wire {
  readonly v?: number;
  readonly type?: string;
  readonly token?: string;
  readonly bridgeId?: string;
  readonly pid?: number;
  readonly generation?: string;
  readonly seq?: number;
  readonly owner?: string | null;
  readonly items?: readonly BridgeItem[];
  readonly item?: BridgeItem;
  readonly id?: string;
  readonly from?: number;
  readonly to?: number;
  readonly text?: string;
  readonly requestId?: string;
  readonly ok?: boolean;
  readonly result?: {
    readonly text?: string;
    readonly from?: number;
    readonly to?: number;
    readonly nextBefore?: string;
    readonly size?: number;
    readonly ended?: boolean;
    readonly at?: number;
    readonly cursor?: string;
  };
  readonly error?: { readonly code?: string };
}

let directory: string;
let server: Server;
let broker: Socket | undefined;
let records: Wire[];
let manager: TerminalSessionManager;
let bridge: TerminalBridge;
let requestCounter = 0;

const shell = () => resolveShellProfile("linux", { SHELL: "/bin/bash" });

function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Missing ${label}`);
  return value;
}

async function until(predicate: () => boolean, label: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      const seen = records.map((record) => record.type ?? record.requestId).join(",");
      throw new Error(`Timed out waiting for ${label}; got ${seen}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Send a request to the plugin and wait for its response. */
async function ask(op: string, fields: Record<string, unknown>): Promise<Wire> {
  requestCounter += 1;
  const requestId = `r${requestCounter}`;
  broker?.write(`${JSON.stringify({ v: BRIDGE_VERSION, requestId, op, ...fields })}\n`);
  await until(() => records.some((r) => r.requestId === requestId), `the response to ${op}`);
  return must(
    records.find((r) => r.requestId === requestId),
    "response",
  );
}

const pushes = (type: string) => records.filter((r) => r.type === type);
const changedItems = () => pushes("changed").map((r) => must(r.item, "item"));
const hasItem = (id: string, accept: (item: BridgeItem) => boolean = () => true) =>
  changedItems().some((item) => item.id === id && accept(item));
const firstSnapshot = () => must(pushes("snapshot")[0], "snapshot");

beforeEach(async () => {
  requestCounter = 0;
  records = [];
  broker = undefined;
  directory = await mkdtemp(join(tmpdir(), "bridge-contract-"));
  const socketPath = join(directory, "t");
  server = createServer((socket) => {
    broker = socket;
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("data", (text: string) => {
      pending += text;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        records.push(JSON.parse(pending.slice(0, end)) as Wire);
        pending = pending.slice(end + 1);
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  manager = new TerminalSessionManager();
  bridge = new TerminalBridge(
    manager,
    { socketPath, token: "tok", bridgeId: "bridge-1" },
    () => "owner-1",
  );
});

afterEach(async () => {
  bridge.dispose();
  broker?.destroy();
  await manager.dispose();
  server.close();
  await rm(directory, { recursive: true, force: true });
});

describe.runIf(process.platform !== "win32")("terminal bridge v1: the plugin's side", () => {
  test("the first records are hello with the token, then a snapshot at seq 0 of the current generation", async () => {
    await until(() => pushes("snapshot").length === 1, "the first snapshot");
    expect(records[0]).toMatchObject({ v: 1, type: "hello", token: "tok", bridgeId: "bridge-1" });
    expect(typeof records[0]?.pid).toBe("number");
    expect(records[1]).toMatchObject({
      v: 1,
      type: "snapshot",
      seq: 0,
      owner: "owner-1",
      items: [],
    });
    expect(records[1]?.generation?.length).toBeGreaterThan(0);
  });

  test("a started terminal is announced with exactly the item fields of v1, and its output and end follow in order", async () => {
    await until(() => pushes("snapshot").length === 1, "the first snapshot");
    const session = manager.start({
      command: "printf 'one\\ntwo\\nthree\\n'; sleep 0.3",
      name: "build",
      background: true,
      cwd: process.cwd(),
      shell: shell(),
    });
    await until(
      () => hasItem(session.id, (item) => item.status === "completed"),
      "the terminal to be reported as completed",
    );

    const generation = firstSnapshot().generation;
    for (const [index, record] of pushes("changed").entries()) {
      expect(record.v).toBe(1);
      expect(record.generation).toBe(generation);
      expect(record.seq).toBe(index + 1);
      const keys = Object.keys(must(record.item, "item"));
      for (const key of REQUIRED_ITEM_FIELDS) expect(keys, `required field ${key}`).toContain(key);
      for (const key of keys) {
        expect(
          [...REQUIRED_ITEM_FIELDS, ...OPTIONAL_ITEM_FIELDS],
          `unknown field ${key}`,
        ).toContain(key);
      }
    }
    const items = changedItems();
    const first = must(items[0], "first item");
    expect(first).toMatchObject({
      id: session.id,
      source: "shell:build",
      name: "build",
      background: true,
      cwd: process.cwd(),
      status: "running",
    });
    expect(first.command).toContain("printf");
    expect(first.shell).toBe(shell().displayName);
    expect(first.family).toBe("posix");
    expect(first.startedAt).toBe(session.startedAt);
    expect(Array.isArray(first.tail)).toBe(true);

    const last = must(items.at(-1), "last item");
    expect(last).toMatchObject({ status: "completed", exitCode: 0 });
    expect(typeof last.endedAt).toBe("number");
    expect(last.tail).toEqual(["two", "three"]);
    expect(last.size).toBeGreaterThan(0);
  });

  test("read pages the log backwards with cursors and says when the terminal ended", async () => {
    await until(() => pushes("snapshot").length === 1, "the first snapshot");
    const session = manager.start({
      command: "for i in 1 2 3 4 5 6 7 8; do echo line-$i; done",
      background: true,
      cwd: process.cwd(),
      shell: shell(),
    });
    await manager.wait(session.source);
    await until(() => hasItem(session.id, (item) => item.status === "completed"), "completion");

    const response = await ask("read", { id: session.id, limit: 1000 });
    expect(response).toMatchObject({ v: 1, ok: true });
    expect(response.result?.text).toContain("line-1");
    expect(response.result?.text).toContain("line-8");
    expect(response.result).toMatchObject({ from: 0, ended: true });
    expect(response.result?.nextBefore).toBeUndefined();
    expect(response.result?.size).toBeGreaterThanOrEqual(response.result?.to ?? Infinity);

    const tail = await ask("read", { id: session.id, limit: 12 });
    expect(tail.result?.text?.length).toBeGreaterThan(0);
    expect(tail.result?.nextBefore).toMatch(/^b:\d+$/u);
    const before = await ask("read", {
      id: session.id,
      before: tail.result?.nextBefore,
      limit: 12,
    });
    expect(before.result?.to).toBeLessThanOrEqual(tail.result?.from ?? -1);
  });

  test("watch answers with the log position and pushes the output after it as contiguous ranges", async () => {
    await until(() => pushes("snapshot").length === 1, "the first snapshot");
    const session = manager.start({
      command: "echo before; sleep 0.5; echo after-1; sleep 0.3; echo after-2; sleep 5",
      background: true,
      cwd: process.cwd(),
      shell: shell(),
    });
    await until(() => hasItem(session.id, (item) => item.tail.includes("before")), "first output");
    const watched = await ask("watch", { id: session.id });
    expect(watched.ok).toBe(true);
    expect(watched.result?.cursor).toBe(`b:${watched.result?.at}`);
    await until(
      () => pushes("output").some((r) => r.text?.includes("after-2") === true),
      "pushed output",
    );
    const outputs = pushes("output");
    expect(outputs[0]?.from).toBe(watched.result?.at);
    for (const [index, output] of outputs.entries()) {
      expect(output).toMatchObject({ v: 1, id: session.id });
      expect(output.generation).toBe(firstSnapshot().generation);
      if (index > 0) expect(output.from).toBe(outputs[index - 1]?.to);
    }
    expect(outputs.map((r) => r.text).join("")).not.toContain("before");
    expect((await ask("unwatch", { id: session.id })).ok).toBe(true);
    await ask("stop", { id: session.id });
  });

  test("input and a key reach the process, and a finished terminal refuses them as not running", async () => {
    await until(() => pushes("snapshot").length === 1, "the first snapshot");
    const session = manager.start({
      command: "IFS= read -r answer; echo got:$answer; sleep 30",
      background: true,
      cwd: process.cwd(),
      shell: shell(),
    });
    expect((await ask("input", { id: session.id, data: "hello\r" })).ok).toBe(true);
    await until(
      () => hasItem(session.id, (item) => item.tail.some((line) => line.includes("got:hello"))),
      "the echoed answer",
    );
    expect((await ask("key", { id: session.id, key: "interrupt" })).ok).toBe(true);
    await until(
      () => hasItem(session.id, (item) => item.status !== "running"),
      "the interrupt to end the terminal",
    );
    expect(await ask("input", { id: session.id, data: "x" })).toMatchObject({
      ok: false,
      error: { code: "not-running" },
    });
    expect(await ask("key", { id: session.id, key: "eof" })).toMatchObject({
      ok: false,
      error: { code: "not-running" },
    });
  });

  test("stop works for a named terminal, keeps the item and its log, and never deletes it", async () => {
    await until(() => pushes("snapshot").length === 1, "the first snapshot");
    const session = manager.start({
      command: "echo started; sleep 60",
      name: "watcher",
      background: true,
      cwd: process.cwd(),
      shell: shell(),
    });
    await until(
      () => hasItem(session.id, (item) => item.tail.includes("started")),
      "the first output",
    );
    const stopped = await ask("stop", { id: session.id });
    expect(stopped).toMatchObject({ v: 1, ok: true });
    await until(
      () => hasItem(session.id, (item) => item.status === "stopped"),
      "the item to be reported as stopped",
    );
    expect(pushes("removed").filter((r) => r.id === session.id)).toEqual([]);
    expect(manager.getById(session.id)?.status).toBe("stopped");
    const read = await ask("read", { id: session.id });
    expect(read.ok).toBe(true);
    expect(read.result?.text).toContain("started");
    expect(read.result?.ended).toBe(true);
    // Stopping again is harmless.
    expect((await ask("stop", { id: session.id })).ok).toBe(true);
  });

  test("a bad request gets a coded error, not silence", async () => {
    await until(() => pushes("snapshot").length === 1, "the first snapshot");
    expect(await ask("read", { id: "missing" })).toMatchObject({
      ok: false,
      error: { code: "expired" },
    });
    expect(await ask("read", {})).toMatchObject({ ok: false, error: { code: "bad-request" } });
    const session = manager.start({
      command: "sleep 30",
      background: true,
      cwd: process.cwd(),
      shell: shell(),
    });
    expect(await ask("read", { id: session.id, before: "nonsense" })).toMatchObject({
      ok: false,
      error: { code: "bad-request" },
    });
    expect(await ask("key", { id: session.id, key: "escape" })).toMatchObject({
      ok: false,
      error: { code: "bad-request" },
    });
    expect(await ask("input", { id: session.id, data: "" })).toMatchObject({
      ok: false,
      error: { code: "bad-request" },
    });
    expect(await ask("frobnicate", { id: session.id })).toMatchObject({
      ok: false,
      error: { code: "bad-request" },
    });
    await ask("stop", { id: session.id });
  });

  test("a new connection starts a new generation with a fresh snapshot of what is running", async () => {
    await until(() => pushes("snapshot").length === 1, "the first snapshot");
    const session = manager.start({
      command: "sleep 30",
      background: true,
      cwd: process.cwd(),
      shell: shell(),
    });
    await until(() => hasItem(session.id), "the item");
    const firstGeneration = firstSnapshot().generation;
    broker?.destroy();
    await until(() => pushes("snapshot").length === 2, "the snapshot after reconnecting", 12000);
    const again = must(pushes("snapshot")[1], "second snapshot");
    expect(again.generation).not.toBe(firstGeneration);
    expect(again.seq).toBe(0);
    expect(again.items?.map((item) => item.id)).toEqual([session.id]);
    expect(pushes("hello")).toHaveLength(2);
    await ask("stop", { id: session.id });
  });
});
