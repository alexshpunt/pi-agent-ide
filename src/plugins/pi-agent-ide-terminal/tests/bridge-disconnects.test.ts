import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, test } from "vitest";

import {
  BridgeHarness,
  must,
  sleep,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/bridge-harness.ts";
import { programCommand } from "#src/plugins/pi-agent-ide-terminal/tests/support/output-generators.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { BRIDGE_LIMITS } from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";

/**
 * What happens to requests, watches and pushes when the broker's connection goes away, never
 * answers or reads too slowly. Real session manager, real Unix socket; synthetic output only.
 */

const shell = () => resolveShellProfile("linux", { SHELL: "/bin/bash" });
const STUBBORN = "trap '' TERM; echo ready; sleep 60";
const TICKER = "for i in $(seq 1 600); do echo tick-$i; sleep 0.1; done";

let harness: BridgeHarness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

function start(h: BridgeHarness, command: string) {
  return h.manager.start({ command, background: true, cwd: process.cwd(), shell: shell() });
}

async function open(): Promise<BridgeHarness> {
  harness = await BridgeHarness.start();
  await harness.ready();
  return harness;
}

describe.runIf(process.platform !== "win32")("terminal bridge: a broker that goes away", () => {
  test("a dropped connection while a watch is active ends the watch, and the plugin reconnects under a new generation with the same ids", async () => {
    const h = await open();
    const session = start(h, TICKER);
    await h.until(() => h.hasItem(session.id), "the item");
    const watched = await h.ask("watch", { id: session.id });
    expect(watched.ok).toBe(true);
    await h.until(() => h.outputs(session.id, 1).length > 0, "pushed output");
    const firstGeneration = must(h.firstSnapshot().generation, "generation");

    h.drop();
    const again = await h.reconnected(2);
    expect(again.generation).not.toBe(firstGeneration);
    expect(again.seq).toBe(0);
    expect(again.items?.map((item) => item.id)).toEqual([session.id]);
    expect(h.pushes("hello").map((r) => r.bridgeId)).toEqual(["bridge-1", "bridge-1"]);

    // The ticker keeps printing, but nobody watches on the new connection.
    await sleep(900);
    expect(h.outputs(session.id, 2)).toEqual([]);
    expect(
      h.records.filter((r) => r.connection === 2 && r.type === "changed").length,
    ).toBeGreaterThan(0);
    for (const record of h.records.filter((r) => r.connection === 2 && r.type === "changed")) {
      expect(record.generation).toBe(again.generation);
    }

    // Watching again starts at the current end of the log and is contiguous.
    const rewatched = await h.ask("watch", { id: session.id });
    expect(rewatched.ok).toBe(true);
    await h.until(() => h.outputs(session.id, 2).length > 1, "output after watching again");
    const pushed = h.outputs(session.id, 2);
    expect(pushed[0]?.from).toBe(rewatched.result?.at);
    for (const [index, push] of pushed.entries()) {
      expect(push.generation).toBe(again.generation);
      if (index > 0) expect(push.from).toBe(pushed[index - 1]?.to);
    }
    await h.ask("stop", { id: session.id });
  }, 30_000);

  test("requests in flight at the drop leave nothing behind: no leaked slot, no answer on the next connection", async () => {
    const h = await open();
    const session = start(h, "echo some-output; sleep 60");
    await h.until(
      () => h.hasItem(session.id, (item) => item.tail.includes("some-output")),
      "the output",
    );
    const burst = Array.from({ length: 40 }, () => h.send("read", { id: session.id, limit: 4096 }));
    h.drop();
    await h.reconnected(2);
    await sleep(300);
    for (const requestId of burst) {
      expect(h.records.filter((r) => r.requestId === requestId && r.connection === 2)).toEqual([]);
    }

    // All 16 request slots are free again: none of 16 concurrent reads is refused as busy.
    const reads = await Promise.all(
      Array.from({ length: 16 }, () => h.ask("read", { id: session.id })),
    );
    expect(reads.map((reply) => reply.ok)).toEqual(Array.from({ length: 16 }, () => true));
    const many = Array.from({ length: BRIDGE_LIMITS.maxPendingRequests + 8 }, () =>
      h.send("read", { id: session.id }),
    );
    const replies = await Promise.all(many.map((id) => h.response(id)));
    expect(replies.every((reply) => reply.ok === true || reply.error?.code === "busy")).toBe(true);
    await h.ask("stop", { id: session.id });
  });

  test("the answer to a request of a dead connection is never delivered on the next connection", async () => {
    const h = await open();
    const session = start(h, STUBBORN);
    await h.until(
      () => h.hasItem(session.id, (item) => item.tail.includes("ready")),
      "the first output",
    );
    // This stop takes the manager's two-second grace period, so it is still running at the drop.
    const stop = h.send("stop", { id: session.id });
    await h.until(
      () => h.hasItem(session.id, (item) => item.status === "stopping"),
      "the stopping item",
    );
    h.drop();
    await h.reconnected(2);
    await h.until(
      () => h.manager.getById(session.id)?.status === "stopped",
      "the stop to finish",
      10_000,
    );
    // Its request id can mean something else to the new connection's broker.
    await sleep(300);
    expect(h.records.filter((r) => r.requestId === stop)).toEqual([]);
    const snapshot = await h.ask("read", { id: session.id });
    expect(snapshot.ok).toBe(true);
    expect(snapshot.result?.ended).toBe(true);
  }, 30_000);

  test("a watch request that finishes after the drop does not register a watch for the new connection", async () => {
    const h = await open();
    const session = start(h, TICKER);
    await h.until(() => h.hasItem(session.id), "the item");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const connection = h.connections;
      h.send("watch", { id: session.id });
      h.drop();
      await h.reconnected(connection + 1);
      await sleep(400);
      expect(h.outputs(session.id, connection + 1), `attempt ${attempt}`).toEqual([]);
    }
    await h.ask("stop", { id: session.id });
  }, 40_000);

  test("a broker that is not there yet is dialed again until it appears", async () => {
    harness = await BridgeHarness.start({ deferListen: true });
    const h = harness;
    const session = start(h, "echo before-the-broker; sleep 60");
    await sleep(700);
    expect(h.records).toEqual([]);
    await h.listen();
    const snapshot = await h.reconnected(1, 8_000);
    expect(snapshot.items?.map((item) => item.id)).toEqual([session.id]);
    expect(h.records[0]).toMatchObject({ type: "hello", token: "tok" });
    await h.ask("stop", { id: session.id });
  });
});

describe.runIf(process.platform !== "win32")(
  "terminal bridge: a broker that reads too slowly",
  () => {
    test("a watcher that is far behind skips ahead and says so with gap, and the pushes stay contiguous afterwards", async () => {
      const h = await open();
      const session = start(
        h,
        `echo armed; sleep 1; ${programCommand("numbered-program.ts", 6400, 20)}`,
      );
      await h.until(
        () => h.hasItem(session.id, (item) => item.tail.includes("armed")),
        "the first output",
      );
      const watched = await h.ask("watch", { id: session.id });
      const at = must(watched.result?.at, "at");
      // 6400 lines of 64 bytes arrive at once: 400 KiB behind a watcher that may lag 256 KiB.
      await h.until(
        () => h.manager.getById(session.id)?.output.includes("N00006399") === true,
        "the burst",
        20_000,
      );
      const path = must(h.manager.getById(session.id), "session").fullOutputPath;
      await h.untilAsync(() => caughtUp(h, session.id, path), "the watcher to catch up", 30_000);
      const log = await readFile(path);
      const pushes = h.outputs(session.id);
      const first = must(
        pushes.find((push) => push.gap === true),
        "a push with gap",
      );
      expect(must(first.from, "from")).toBeGreaterThan(at);
      expect(Buffer.from(first.text ?? "").equals(log.subarray(first.from, first.to))).toBe(true);
      expect(pushes.at(-1)?.to).toBe(log.length);
      for (const [index, push] of pushes.entries()) {
        if (index > 0 && push.gap !== true) expect(push.from).toBe(pushes[index - 1]?.to);
      }
      await h.ask("stop", { id: session.id });
    }, 45_000);

    test("a broker that stops reading gets bounded queued output, then catches up when it reads again", async () => {
      const h = await open();
      const session = start(
        h,
        `echo armed; sleep 1; ${programCommand("numbered-program.ts", 120_000, 30)}`,
      );
      await h.until(
        () => h.hasItem(session.id, (item) => item.tail.includes("armed")),
        "the first output",
      );
      await h.ask("watch", { id: session.id });
      h.stallReading();
      // A watcher that could push 128 KiB every 100 ms would queue 5 MiB or more in this time.
      await sleep(4_000);
      const resumedAt = Date.now();
      const recordsBefore = h.records.length;
      h.resumeReading();
      await h.until(
        () => h.manager.getById(session.id)?.output.includes("N00119999") === true,
        "the flood to end",
        30_000,
      );
      const path = must(h.manager.getById(session.id), "session").fullOutputPath;
      await h.untilAsync(() => caughtUp(h, session.id, path), "the watcher to catch up", 60_000);

      // What was held for the stalled reader: the plugin's queue (1 MiB) and the kernel's buffers,
      // plus the few pushes a 300 ms window adds.
      const held = h.records
        .slice(recordsBefore)
        .filter((r) => (r.receivedAt ?? Infinity) <= resumedAt + 300)
        .reduce((sum, r) => sum + (r.bytes ?? 0), 0);
      expect(held).toBeGreaterThan(0);
      expect(held).toBeLessThan(2.4 * 1024 * 1024);

      // The updates that were dropped while the queue was full come back as a new snapshot.
      expect(h.pushes("snapshot").length).toBeGreaterThan(1);
      const log = await readFile(path);
      const pushes = h.outputs(session.id);
      expect(pushes.at(-1)?.to).toBe(log.length);
      expect(pushes.some((push) => push.gap === true)).toBe(true);
      await h.ask("stop", { id: session.id });
    }, 150_000);
  },
);

/** True once the last push of a terminal ends at the end of its log. */
async function caughtUp(h: BridgeHarness, id: string, path: string): Promise<boolean> {
  const size = (await readFile(path)).length;
  return h.outputs(id).at(-1)?.to === size;
}
