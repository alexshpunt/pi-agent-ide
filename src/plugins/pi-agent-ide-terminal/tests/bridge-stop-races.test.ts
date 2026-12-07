import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  BridgeHarness,
  must,
  sleep,
} from "#src/plugins/pi-agent-ide-terminal/tests/support/bridge-harness.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";

/**
 * `stop` and its neighbors under races, against a real session manager and a real socket. Every
 * command is synthetic. A terminal that ignores SIGTERM takes the manager's two-second grace
 * period to stop, which keeps a stop in flight long enough to race against it.
 */

const shell = () => resolveShellProfile("linux", { SHELL: "/bin/bash" });
const STUBBORN = "trap '' TERM; echo ready; sleep 60";
const ENDED = ["completed", "failed", "stopped", "cancelled", "lost"];

let harness: BridgeHarness;

beforeEach(async () => {
  harness = await BridgeHarness.start();
  await harness.ready();
});

afterEach(async () => {
  await harness.close();
});

function start(command: string, name?: string) {
  return harness.manager.start({
    command,
    ...(name === undefined ? {} : { name }),
    background: true,
    cwd: process.cwd(),
    shell: shell(),
  });
}

const statusesOf = (id: string) =>
  harness
    .changedItems()
    .filter((item) => item.id === id)
    .map((item) => item.status);

describe.runIf(process.platform !== "win32")("terminal bridge: stop races", () => {
  test("a stop that lands while the process exits by itself leaves one consistent, readable ended item", async () => {
    // The command ends 40 to 240 ms after it starts; the stop request is timed to land around it.
    for (const lifetimeMs of [40, 80, 120, 160, 200, 240]) {
      const session = start(`echo lived-${lifetimeMs}; sleep ${lifetimeMs / 1000}`);
      const wait = session.startedAt + lifetimeMs - 10 - Date.now();
      if (wait > 0) await sleep(wait);
      const stopped = await harness.ask("stop", { id: session.id });
      expect(stopped.ok, `stop at ${lifetimeMs} ms`).toBe(true);
      expect(ENDED).toContain(stopped.result?.status);
      await harness.until(
        () => harness.hasItem(session.id, (item) => ENDED.includes(item.status)),
        `the end of the ${lifetimeMs} ms terminal`,
      );
      const final = harness.lastItem(session.id);
      expect(final.status).toBe(manager(session.id).status);
      expect(typeof final.endedAt).toBe("number");
      const read = await harness.ask("read", { id: session.id });
      expect(read.ok).toBe(true);
      expect(read.result?.ended).toBe(true);
      expect(read.result?.text).toContain(`lived-${lifetimeMs}`);
    }
    expect(harness.pushes("removed")).toEqual([]);
  });

  test("concurrent stops are idempotent: one ending, the item stays, its log and exit status are kept", async () => {
    const session = start(STUBBORN);
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.tail.includes("ready")),
      "the first output",
    );
    const requests = [1, 2, 3].map(() => harness.send("stop", { id: session.id }));
    const replies = await Promise.all(requests.map((id) => harness.response(id, 15_000)));
    for (const reply of replies) {
      expect(reply.ok).toBe(true);
      expect(reply.result?.status).toBe("stopped");
    }
    const ended = manager(session.id);
    const endedAt = ended.endedAt;
    expect(ended.status).toBe("stopped");
    expect(endedAt).toBeGreaterThan(0);
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.status === "stopped"),
      "the stopped item",
    );
    await sleep(300);
    const before = harness.changedItems().length;

    // A stop after the end changes nothing and says nothing.
    expect((await harness.ask("stop", { id: session.id })).result?.status).toBe("stopped");
    await sleep(300);
    expect(manager(session.id).endedAt).toBe(endedAt);
    expect(harness.changedItems().length).toBe(before);

    const statuses = statusesOf(session.id);
    expect(statuses).toContain("stopping");
    expect(statuses.at(-1)).toBe("stopped");
    expect(statuses.filter((status) => status === "stopped")).toHaveLength(1);
    expect(harness.pushes("removed").filter((r) => r.id === session.id)).toEqual([]);

    const read = await harness.ask("read", { id: session.id });
    expect(read.result?.text).toContain("ready");
    expect(read.result?.ended).toBe(true);
    for (const op of [
      ["input", { data: "x" }],
      ["key", { key: "interrupt" }],
      ["key", { key: "eof" }],
    ] as const) {
      expect(await harness.ask(op[0], { id: session.id, ...op[1] })).toMatchObject({
        ok: false,
        error: { code: "not-running" },
      });
    }
  }, 30_000);

  test("input and keys while a stop is in progress are refused as not running", async () => {
    const session = start(STUBBORN);
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.tail.includes("ready")),
      "the first output",
    );
    const stop = harness.send("stop", { id: session.id });
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.status === "stopping"),
      "the stopping item",
    );
    expect(await harness.ask("input", { id: session.id, data: "late\r" })).toMatchObject({
      ok: false,
      error: { code: "not-running" },
    });
    expect(await harness.ask("key", { id: session.id, key: "interrupt" })).toMatchObject({
      ok: false,
      error: { code: "not-running" },
    });
    expect((await harness.response(stop, 15_000)).ok).toBe(true);
  }, 30_000);

  test("stopping a terminal that already ended answers with its status and changes nothing", async () => {
    const session = start("echo done-quickly");
    await harness.manager.wait(session.source);
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.status === "completed"),
      "the completed item",
    );
    const before = harness.changedItems().length;
    const endedAt = manager(session.id).endedAt;
    const reply = await harness.ask("stop", { id: session.id });
    expect(reply).toMatchObject({ ok: true, result: { status: "completed" } });
    await sleep(300);
    expect(harness.changedItems().length).toBe(before);
    expect(manager(session.id).endedAt).toBe(endedAt);
    expect(manager(session.id).exitCode).toBe(0);
  });

  test("a named terminal is stopped by id although the manager resolves only shell:<name>", async () => {
    const session = start("echo started; sleep 60", "watcher");
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.tail.includes("started")),
      "the first output",
    );
    // The manager's own address rules, which the bridge works around by passing `source`.
    expect(harness.manager.get(session.id)).toBeUndefined();
    expect(harness.manager.get("shell:watcher")?.id).toBe(session.id);
    expect(await harness.ask("stop", { id: session.id })).toMatchObject({
      ok: true,
      result: { status: "stopped" },
    });
    expect(manager(session.id).name).toBe("watcher");
  });

  test("a rename before the request is handled does not break stop, input or read, which all go by id", async () => {
    const session = start("IFS= read -r line; echo got:$line; sleep 60", "first-name");
    await harness.until(() => harness.hasItem(session.id), "the item");

    // The rename happens in the same tick the request is written; the request arrives after it.
    const input = harness.send("input", { id: session.id, data: "one\r" });
    harness.manager.rename("shell:first-name", "second-name");
    expect((await harness.response(input)).ok).toBe(true);
    await harness.until(
      () =>
        harness.hasItem(
          session.id,
          (item) => item.name === "second-name" && item.tail.some((l) => l.includes("got:one")),
        ),
      "the renamed item with the answer",
    );
    const renamed = harness.lastItem(session.id);
    expect(renamed.source).toBe("shell:second-name");
    expect(harness.manager.get("shell:first-name")).toBeUndefined();

    const stop = harness.send("stop", { id: session.id });
    harness.manager.rename("shell:second-name", "third-name");
    expect(await harness.response(stop, 15_000)).toMatchObject({
      ok: true,
      result: { status: "stopped" },
    });
    expect((await harness.ask("read", { id: session.id })).result?.text).toContain("got:one");
  }, 30_000);

  test("a rename while the stop is waiting for the process keeps the same terminal, id and log", async () => {
    const session = start(STUBBORN, "before");
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.tail.includes("ready")),
      "the first output",
    );
    const stop = harness.send("stop", { id: session.id });
    await harness.until(
      () => harness.hasItem(session.id, (item) => item.status === "stopping"),
      "the stopping item",
    );
    harness.manager.rename("shell:before", "after");
    const reply = await harness.response(stop, 15_000);
    expect(reply).toMatchObject({ ok: true, result: { status: "stopped" } });
    await harness.until(
      () =>
        harness.hasItem(session.id, (item) => item.status === "stopped" && item.name === "after"),
      "the stopped item under its new name",
    );
    expect(harness.pushes("removed")).toEqual([]);
    expect((await harness.ask("stop", { id: session.id })).ok).toBe(true);
  }, 30_000);

  test("a request about a terminal of another Pi session or an unknown id is refused, never acted on", async () => {
    const other = harness.manager.start({
      command: "sleep 60",
      background: true,
      cwd: process.cwd(),
      shell: shell(),
    });
    // Terminals without an origin belong to everyone; give this one a foreign owner.
    other.origin = { sessionId: "someone-else", toolCallId: "t", parentToolCallId: "p" };
    expect(await harness.ask("stop", { id: other.id })).toMatchObject({
      ok: false,
      error: { code: "not-found" },
    });
    expect(await harness.ask("stop", { id: "000000000000" })).toMatchObject({
      ok: false,
      error: { code: "expired" },
    });
    expect(other.status).toBe("running");
    await harness.manager.stop(other.source);
  });
});

function manager(id: string) {
  return must(harness.manager.getById(id), `session ${id}`);
}
