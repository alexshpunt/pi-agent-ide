import { readFile, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  BridgeHarness,
  must,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/bridge-harness.ts";
import {
  checkPages,
  lf,
  REPLACEMENT,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/page-checks.ts";
import { programCommand } from "#src/plugins/pi-agent-ide-terminal/tests/support/output-generators.ts";
import {
  numberedText,
  unicodeText,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/text-lines.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { BRIDGE_LIMITS } from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";

/**
 * Paging and pushing the output log: Unicode across page and push boundaries, megabytes of
 * output, expiry and bad cursors. Real session manager and socket; the output is synthetic and
 * produced by `node` inside the terminal. BRIDGE_TEST_LINES shrinks the large run on a small
 * machine (64 bytes per line; the default is about 7.7 MB).
 */

const shell = () => resolveShellProfile("linux", { SHELL: "/bin/bash" });
const LARGE_LINES = Number(process.env.BRIDGE_TEST_LINES ?? 120_000);
const UNICODE_LINES = 6000;

let harness: BridgeHarness;

beforeEach(async () => {
  harness = await BridgeHarness.start();
  await harness.ready();
});

afterEach(async () => {
  await harness.close();
});

function start(command: string, background = true) {
  return harness.manager.start({ command, background, cwd: process.cwd(), shell: shell() });
}

async function finished(command: string) {
  const session = start(command);
  await harness.manager.wait(session.source);
  expect(session.exitCode).toBe(0);
  await harness.until(
    () => harness.hasItem(session.id, (item) => item.status === "completed"),
    "completion",
  );
  return { session, log: await readFile(session.fullOutputPath) };
}

describe.runIf(process.platform !== "win32")("terminal bridge: Unicode output", () => {
  test("pages of any size concatenate byte-exactly and never split a code point", async () => {
    const { session, log } = await finished(programCommand("unicode-program.ts", UNICODE_LINES));
    // The log is the program's text; the PTY only turns LF into CR LF.
    expect(lf(log.toString("utf8"))).toBe(unicodeText(UNICODE_LINES));
    expect(log.length).toBeGreaterThan(3 * BRIDGE_LIMITS.maxPageBytes);
    expect(log.toString("utf8")).not.toContain(REPLACEMENT);

    // Sizes that cut CJK (3 bytes), emoji (4 bytes), Cyrillic (2 bytes) and ZWJ sequences anywhere.
    for (const limit of [1000, 4097, 7777, 65_536, 1_000_000]) {
      const { text, pages } = await harness.readAll(session.id, limit);
      checkPages(pages, log, limit);
      expect(Buffer.from(text).equals(log), `limit ${limit}`).toBe(true);
    }
  }, 60_000);

  test("a page smaller than one code point still makes progress and never ends inside a code point", async () => {
    const { session, log } = await finished(programCommand("unicode-program.ts", 5));
    for (const limit of [1, 2, 3, 4, 5]) {
      const { text, pages } = await harness.readAll(session.id, limit);
      checkPages(pages, log, limit);
      expect(Buffer.from(text).equals(log), `limit ${limit}`).toBe(true);
    }
  }, 60_000);

  test("watch pushes across 128 KiB boundaries are contiguous, whole code points, and equal the log", async () => {
    const session = start(`echo armed; sleep 1; ${programCommand("unicode-program.ts", 1200, 5)}`);
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.tail.includes("armed")),
      "the first output",
    );
    const watched = await harness.ask("watch", { id: session.id });
    const at = must(watched.result?.at, "at");
    const expected = unicodeText(1200);
    await harness.until(
      () => harness.manager.getById(session.id)?.output.includes("L1199:") === true,
      "the output",
      20_000,
    );
    await harness.until(
      () => harness.outputs(session.id).reduce((n, r) => n + (r.to ?? 0) - (r.from ?? 0), 0) > 0,
      "pushes",
    );
    const log = await readFile(session.fullOutputPath);
    await harness.untilAsync(
      async () => harness.outputs(session.id).at(-1)?.to === log.length,
      "the last push to reach the end of the log",
    );
    const pushes = harness.outputs(session.id);
    expect(pushes.some((push) => push.gap === true)).toBe(false);
    expect(pushes[0]?.from).toBe(at);
    for (const [index, push] of pushes.entries()) {
      const text = push.text ?? "";
      expect(text).not.toContain(REPLACEMENT);
      expect(Buffer.byteLength(text)).toBe(must(push.to, "to") - must(push.from, "from"));
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(BRIDGE_LIMITS.maxPageBytes);
      if (index > 0) expect(push.from).toBe(pushes[index - 1]?.to);
    }
    const joined = Buffer.concat(pushes.map((push) => Buffer.from(push.text ?? "")));
    expect(joined.equals(log.subarray(at))).toBe(true);
    expect(lf(log.toString("utf8"))).toContain(expected.slice(-200));
    // The whole log is also readable through pages: pushes and pages agree on every byte.
    const { text } = await harness.readAll(session.id, 100_000);
    expect(Buffer.from(text).equals(log)).toBe(true);
    await harness.ask("stop", { id: session.id });
  }, 60_000);

  test("carriage returns and backspaces survive paging, and the item tail shows the overwritten lines", async () => {
    const { session, log } = await finished(
      `for i in $(seq 1 5000); do printf 'bar %04d [##   ]\\rbar %04d [#####]\\n' $i $i; done; printf 'x\\by\\n'`,
    );
    const text = log.toString("utf8");
    expect(text).toContain("\r");
    expect(text).toContain("\b");
    expect(text).toContain("bar 0001 [##   ]\rbar 0001 [#####]");
    expect(log.length).toBeGreaterThan(BRIDGE_LIMITS.maxPageBytes);
    for (const limit of [999, 8192, 65_536]) {
      const all = await harness.readAll(session.id, limit);
      checkPages(all.pages, log, limit);
      expect(Buffer.from(all.text).equals(log), `limit ${limit}`).toBe(true);
      expect(all.text).toContain("x\by");
    }
    expect(harness.lastItem(session.id).tail).toEqual(["bar 5000 [#####]", "y"]);
  }, 60_000);

  test("a terminal with no output reads as an empty page", async () => {
    const session = start("sleep 30");
    await harness.until(() => harness.hasItem(session.id), "the item");
    expect(await harness.ask("read", { id: session.id })).toMatchObject({
      ok: true,
      result: { text: "", from: 0, to: 0, size: 0, ended: false },
    });
    const empty = await harness.ask("read", { id: session.id });
    expect(empty.result?.nextBefore).toBeUndefined();
    await harness.ask("stop", { id: session.id });
  });
});

describe.runIf(process.platform !== "win32")("terminal bridge: large output", () => {
  test("megabytes written fast page back to the exact bytes, in clamped pages, with bounded memory", async () => {
    const rssAtStart = process.memoryUsage().rss;
    let peak = rssAtStart;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 50);
    try {
      const session = start(programCommand("numbered-program.ts", LARGE_LINES));
      const watched = await harness.ask("watch", { id: session.id });
      expect(watched.ok).toBe(true);
      await harness.manager.wait(session.source);
      expect(session.exitCode).toBe(0);
      await harness.until(
        () => harness.hasItem(session.id, (item) => item.status === "completed"),
        "completion",
        20_000,
      );
      const log = await readFile(session.fullOutputPath);
      expect(lf(log.toString("utf8")) === numberedText(LARGE_LINES)).toBe(true);
      expect(harness.lastItem(session.id).size).toBe(log.length);
      // The manager keeps one million characters in memory; the rest is the log file.
      expect(session.output.length).toBeLessThanOrEqual(1_000_000);
      expect(log.length).toBeGreaterThan(LARGE_LINES * 64);

      // The clamp: a request for 10 MB returns pages of at most 128 KiB.
      const first = await harness.ask("read", { id: session.id, limit: 10_000_000 });
      const firstBytes = Buffer.byteLength(first.result?.text ?? "");
      expect(firstBytes).toBeLessThanOrEqual(BRIDGE_LIMITS.maxPageBytes);
      expect(firstBytes).toBeGreaterThan(BRIDGE_LIMITS.maxPageBytes / 2);
      // The default is 64 KiB.
      const byDefault = await harness.ask("read", { id: session.id });
      expect(Buffer.byteLength(byDefault.result?.text ?? "")).toBeLessThanOrEqual(
        BRIDGE_LIMITS.defaultPageBytes,
      );

      const all = await harness.readAll(session.id, 10_000_000);
      checkPages(all.pages, log, 10_000_000);
      expect(all.pages.length).toBeGreaterThanOrEqual(
        Math.floor(log.length / BRIDGE_LIMITS.maxPageBytes),
      );
      expect(Buffer.from(all.text).equals(log)).toBe(true);

      // Every push of the watcher was one bounded page; the watcher never skipped silently.
      await harness.untilAsync(
        async () => harness.outputs(session.id).at(-1)?.to === log.length,
        "the watcher to reach the end of the log",
        30_000,
      );
      const pushes = harness.outputs(session.id);
      for (const [index, push] of pushes.entries()) {
        expect(Buffer.byteLength(push.text ?? "")).toBeLessThanOrEqual(BRIDGE_LIMITS.maxPageBytes);
        if (index > 0 && push.gap !== true) expect(push.from).toBe(pushes[index - 1]?.to);
      }
      expect(must(pushes.at(-1), "last push").to).toBe(log.length);
      // A generous bound: eight megabytes of output must not cost hundreds of megabytes.
      const grown = (peak - rssAtStart) / (1024 * 1024);
      console.log(`large output: ${log.length} bytes, peak RSS growth ${grown.toFixed(0)} MiB`);
      expect(grown).toBeLessThan(450);
    } finally {
      clearInterval(sampler);
    }
  }, 180_000);

  test("a log that is gone reads as expired, and a watch on it is refused the same way", async () => {
    const { session } = await finished("echo synthetic");
    await rm(session.fullOutputPath);
    expect(await harness.ask("read", { id: session.id })).toMatchObject({
      ok: false,
      error: { code: "expired" },
    });
    expect(await harness.ask("watch", { id: session.id })).toMatchObject({
      ok: false,
      error: { code: "expired" },
    });
    // The item itself stays and is still stoppable.
    expect(await harness.ask("stop", { id: session.id })).toMatchObject({ ok: true });
  });

  test("a terminal that the manager evicted is announced as removed and reads as expired", async () => {
    const ids: string[] = [];
    // The manager keeps 50 finished sessions; foreground ones past that are forgotten.
    for (let index = 0; index < 56; index += 1) {
      const session = start(`echo synthetic-${index}`, false);
      ids.push(session.id);
      await harness.manager.wait(session.source);
    }
    await harness.until(
      () => harness.pushes("removed").length >= 6,
      "removed records for the evicted terminals",
      20_000,
    );
    const removed = harness.pushes("removed").map((r) => r.id);
    expect(removed.length).toBeGreaterThanOrEqual(6);
    for (const id of removed) {
      expect(ids).toContain(id);
      expect(await harness.ask("read", { id: must(id, "id") })).toMatchObject({
        ok: false,
        error: { code: "expired" },
      });
    }
    // Contiguous sequence numbers across changed and removed records of one generation.
    const generation = harness.firstSnapshot().generation;
    const sequence = harness.records
      .filter((r) => r.generation === generation && (r.type === "changed" || r.type === "removed"))
      .map((r) => r.seq);
    expect(sequence).toEqual(sequence.map((_, index) => index + 1));
  }, 120_000);

  test("bad cursors and limits are refused, and extreme valid ones clamp", async () => {
    const { session, log } = await finished(programCommand("numbered-program.ts", 200));
    for (const before of [
      "b:-1",
      "b:abc",
      "b:",
      "",
      "b:1.5",
      "b: 5",
      "B:5",
      "5",
      "b:0x10",
      "b:1234567890123456",
      "b:5;b:6",
      "b:5\n",
      null,
      5,
      {},
    ]) {
      expect(
        await harness.ask("read", { id: session.id, before }),
        JSON.stringify(before),
      ).toMatchObject({
        ok: false,
        error: { code: "bad-request" },
      });
    }
    for (const limit of ["10", null, {}, [], true]) {
      expect(
        await harness.ask("read", { id: session.id, limit }),
        JSON.stringify(limit),
      ).toMatchObject({
        ok: false,
        error: { code: "bad-request" },
      });
    }
    for (const id of [undefined, 5, null, {}]) {
      expect(await harness.ask("read", { id })).toMatchObject({
        ok: false,
        error: { code: "bad-request" },
      });
    }
    // b:0 is the start of the log: an empty page. A cursor past the end is the end.
    expect(await harness.ask("read", { id: session.id, before: "b:0" })).toMatchObject({
      ok: true,
      result: { text: "", from: 0, to: 0 },
    });
    const beyond = await harness.ask("read", { id: session.id, before: "b:999999999999999" });
    expect(beyond.result?.to).toBe(log.length);
    for (const limit of [0, -5, 1.9, 5e9]) {
      const reply = await harness.ask("read", { id: session.id, limit });
      expect(reply.ok, `limit ${limit}`).toBe(true);
      expect(Buffer.byteLength(reply.result?.text ?? "")).toBeLessThanOrEqual(
        BRIDGE_LIMITS.maxPageBytes,
      );
    }
  }, 60_000);
});
