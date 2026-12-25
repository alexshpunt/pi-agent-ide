import { expect, test } from "vitest";

import {
  admissionDecision,
  belowAvailableMemory,
  exceedsMemoryLimit,
  isPressureVictim,
  PRESSURE_MIN_IDLE_MS,
  stoppedServerNotice,
  type PeerStatus,
} from "./shared-server-policy.mjs";

const NOW = 1_000_000;

function peer(key: string, overrides: Partial<PeerStatus> = {}): PeerStatus {
  return {
    key,
    class: "rust-analyzer",
    root: `/work/${key}`,
    admitted: true,
    running: true,
    busy: false,
    lastActiveAt: NOW - 60_000,
    ...overrides,
  };
}

test("a free slot is taken without stopping anything", () => {
  expect(admissionDecision([peer("a")], 2)).toEqual({ action: "start" });
  expect(admissionDecision([], 2)).toEqual({ action: "start" });
});

test("a full class stops its least recently used idle server", () => {
  const decision = admissionDecision(
    [peer("recent", { lastActiveAt: NOW - 1000 }), peer("oldest", { lastActiveAt: NOW - 90_000 })],
    2,
  );
  expect(decision).toMatchObject({ action: "evict", peer: { key: "oldest" } });
});

test("a full class never stops a busy or still starting server, and waits instead", () => {
  const decision = admissionDecision(
    [peer("busy", { busy: true }), peer("starting", { running: false })],
    2,
  );
  expect(decision).toEqual({ action: "wait" });
});

test("a full class skips busy servers when it picks the one to stop", () => {
  const decision = admissionDecision(
    [peer("busy-and-oldest", { busy: true, lastActiveAt: 1 }), peer("idle")],
    2,
  );
  expect(decision).toMatchObject({ action: "evict", peer: { key: "idle" } });
});

test("lowering the maximum below the running count still stops one server at a time", () => {
  expect(admissionDecision([peer("a"), peer("b"), peer("c")], 1)).toMatchObject({
    action: "evict",
  });
});

test("only the least recently used idle server yields to memory pressure", () => {
  const statuses = [
    peer("a", { lastActiveAt: NOW - 30_000 }),
    peer("b", { lastActiveAt: NOW - 50_000 }),
    peer("busy", { busy: true, lastActiveAt: 1 }),
  ];
  expect(statuses.filter((status) => isPressureVictim(status.key, statuses, NOW))).toEqual([
    statuses[1],
  ]);
});

test("a server used a moment ago is not stopped for memory pressure", () => {
  const statuses = [peer("fresh", { lastActiveAt: NOW - PRESSURE_MIN_IDLE_MS + 1 })];
  expect(isPressureVictim("fresh", statuses, NOW)).toBe(false);
});

test("a server inside its own in-use time does not yield to memory pressure", () => {
  const statuses = [
    peer("typescript", { lastActiveAt: NOW - 60_000, pressureIdleMs: 90_000 }),
    peer("rust", { lastActiveAt: NOW - 20_000 }),
  ];
  expect(statuses.filter((status) => isPressureVictim(status.key, statuses, NOW))).toEqual([
    statuses[1],
  ]);
  expect(isPressureVictim("typescript", statuses, NOW + 40_000)).toBe(true);
});

test("a host of an older version, whose status says no in-use time, yields after the default", () => {
  const older = peer("older", { lastActiveAt: NOW - PRESSURE_MIN_IDLE_MS });
  const newer = peer("newer", { lastActiveAt: NOW - 60_000, pressureIdleMs: 90_000 });
  expect(isPressureVictim("older", [older, newer], NOW)).toBe(true);
});

test("an attach that spares recently used servers evicts only one that was unused long enough", () => {
  const recent = peer("recent", { lastActiveAt: NOW - 30_000 });
  const stale = peer("stale", { lastActiveAt: NOW - 100_000 });
  expect(admissionDecision([recent], 1, 90_000, NOW)).toEqual({ action: "wait" });
  expect(admissionDecision([recent, stale], 2, 90_000, NOW)).toMatchObject({
    action: "evict",
    peer: { key: "stale" },
  });
});

test.each([
  [9 * 1024 ** 3, 8 * 1024 ** 3, true],
  [8 * 1024 ** 3, 8 * 1024 ** 3, false],
  [9 * 1024 ** 3, 0, false],
  [undefined, 8 * 1024 ** 3, false],
])("memory limit: %j against %j is %j", (rss, limit, expected) => {
  expect(exceedsMemoryLimit(rss, limit)).toBe(expected);
});

test.each([
  [2 * 1024 ** 3, 3 * 1024 ** 3, true],
  [3 * 1024 ** 3, 3 * 1024 ** 3, false],
  [1, 0, false],
  [undefined, 3 * 1024 ** 3, false],
])("available memory: %j against threshold %j is %j", (available, threshold, expected) => {
  expect(belowAvailableMemory(available, threshold)).toBe(expected);
});

test("a memory restart gives the agent a notice, and an unknown stop reason none", () => {
  expect(
    stoppedServerNotice({
      reason: "memory-limit",
      class: "rust-analyzer",
      rssBytes: 9.5 * 1024 ** 3,
      limitBytes: 8 * 1024 ** 3,
    }),
  ).toBeTypeOf("string");
  expect(stoppedServerNotice({ reason: "unknown" })).toBeUndefined();
});
