import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, expect, test } from "vitest";

import { withScriptTool } from "#src/codex/models.ts";
import { withoutNestedCalls } from "#src/codex/nested-calls.ts";
import { passLines } from "#src/codex/run-codex.ts";
import { userOfConnection } from "#src/codex/same-user-server.ts";
import { type ItemMessage, ScriptItems } from "#src/codex/script-items.ts";

let folder: string;
let shown: ItemMessage[];
let items: ScriptItems;

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "script-items-"));
  shown = [];
  items = new ScriptItems((message) => shown.push(message));
});

afterEach(() => rm(folder, { recursive: true, force: true }));

function hear(message: Readonly<Record<string, unknown>>): void {
  items.heard(JSON.stringify(message));
}

function turn(event: "started" | "completed", threadId: string): void {
  hear({ method: `turn/${event}`, params: { threadId, turn: { id: `turn of ${threadId}` } } });
}

function script(callId: string, session = "one") {
  const callerTools = { tools: [], call: () => Promise.resolve() };
  return { callId, session, code: "return 1", callerTools };
}

const DONE = Promise.resolve({ content: [{ type: "text" as const, text: "1" }], isError: false });
const NEVER = new Promise<never>(() => {});

test("the client gets a script as a tool call of the turn that runs", async () => {
  turn("started", "main");
  await items.show(script("call_1"), DONE);
  const place = { threadId: "main", turnId: "turn of main" };
  const item = { type: "mcpToolCall", id: "call_1", arguments: { code: "return 1" } };
  expect(shown).toMatchObject([
    { method: "item/started", params: { ...place, item: { ...item, status: "inProgress" } } },
    { method: "item/completed", params: { ...place, item: { ...item, status: "completed" } } },
  ]);
});

test("a script that still runs at the end of its turn gets an end before it", async () => {
  turn("started", "main");
  void items.show(script("call_1"), NEVER);
  await expect.poll(() => shown.length).toBe(1);
  turn("completed", "main");
  expect(shown[1]).toMatchObject({
    method: "item/completed",
    params: { item: { status: "failed" } },
  });
});

test("with several threads, a script belongs to the one that has its call", async () => {
  for (const id of ["main", "helper"]) {
    const file = path.join(folder, id);
    await writeFile(file, JSON.stringify({ call_id: `call of ${id}` }));
    hear({ method: "thread/started", params: { thread: { id, path: file } } });
    turn("started", id);
  }
  await items.show(script("call of helper", "two"), DONE);
  // Codex can write the next call later, and the thread of the session stays the same.
  await items.show(script("not written", "two"), DONE);
  expect(shown.map(({ params }) => params)).toMatchObject(
    Array.from({ length: 4 }, () => ({ threadId: "helper" })),
  );
});

test("the client does not get the calls of a script a second time", () => {
  const call = { id: "exec-1", type: "mcpToolCall" };
  const picture = { id: "exec-2", type: "imageGeneration" };
  const own = { id: "call_1", type: "mcpToolCall" };
  const news = (item: typeof call) => JSON.stringify({ method: "item/started", params: { item } });
  expect(withoutNestedCalls(news(call))).toBeUndefined();
  expect(withoutNestedCalls(news(picture))).toBe(news(picture));
  expect(withoutNestedCalls(news(own))).toBe(news(own));
  const progress = { method: "item/mcpToolCall/progress", params: { itemId: "exec-1" } };
  expect(withoutNestedCalls(JSON.stringify(progress))).toBeUndefined();

  const page = (...items: (typeof call)[]) =>
    JSON.stringify({ id: 1, result: { data: items.map((item) => ({ turnId: "1", item })) } });
  expect(withoutNestedCalls(page(own, call, picture))).toBe(page(own, picture));
  const history = (...items: (typeof call)[]) =>
    JSON.stringify({ id: 1, result: { thread: { turns: [{ id: "1", items }] } } });
  expect(withoutNestedCalls(history(own, call, picture))).toBe(history(own, picture));
});

test("lines stay whole when they come in parts", async () => {
  const output = new PassThrough();
  const parts = ['{"a":', '"ä', '"}\nsecret\n{"b"', ":1}\n"].map((part) => Buffer.from(part));
  await passLines(Readable.from(parts), output, (line) => (line === "secret" ? undefined : line));
  output.end();
  expect(await text(output)).toBe('{"a":"ä"}\n{"b":1}\n');
});

test("each model gets the description and loses the tool for patches", () => {
  const model = { slug: "luna", apply_patch_tool_type: "freeform", model_messages: { a: 1 } };
  expect(withScriptTool({ models: [model, { slug: "sol" }], other: 1 }, "text")).toMatchObject({
    other: 1,
    models: [
      {
        slug: "luna",
        apply_patch_tool_type: null,
        model_messages: { a: 1, tools: { code_mode: { exec: { description: "text" } } } },
      },
      { slug: "sol", apply_patch_tool_type: null },
    ],
  });
  expect(() => withScriptTool({ models: [] }, "text")).toThrow(/./u);
});

test("the user of a connection is the one at the end of the client", () => {
  const table = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid
   0: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000     0        0 1
   1: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 2`;
  expect(userOfConnection(table, 50_000, 8080)).toBe(1000);
  expect(userOfConnection(table, 50_001, 8080)).toBeUndefined();
});
