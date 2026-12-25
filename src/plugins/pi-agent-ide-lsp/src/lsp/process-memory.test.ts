import { expect, test } from "vitest";

import {
  availableMemoryBytes,
  parseWindowsMemorySample,
  combineAvailableMemory,
  parseMeminfoAvailable,
  parseProcStatus,
  parsePsTable,
  processTreeRss,
  sumTree,
} from "./process-memory.mjs";

test("reads available memory from /proc/meminfo", () => {
  expect(
    parseMeminfoAvailable("MemTotal:  32768000 kB\nMemFree:  100 kB\nMemAvailable:    2048 kB\n"),
  ).toBe(2048 * 1024);
  expect(parseMeminfoAvailable("MemTotal: 1 kB\n")).toBeUndefined();
});

test("accepts only fresh, valid Windows memory samples", () => {
  const now = 100_000;
  const sample = (timestamp: unknown, available: unknown) =>
    JSON.stringify({ timestamp_ms: timestamp, available_bytes: available });
  expect(parseWindowsMemorySample(sample(now, 0), now)).toBe(0);
  expect(parseWindowsMemorySample(sample(now - 15_000, 2048), now)).toBe(2048);
  for (const invalid of [
    "not json",
    "{}",
    sample(now + 1, 100),
    sample(now - 15_001, 100),
    sample(now, -1),
    sample(now, 1.5),
    sample(now, "100"),
    sample(1.5, 100),
    sample(now, Number.MAX_SAFE_INTEGER + 1),
  ])
    expect(parseWindowsMemorySample(invalid, now)).toBeUndefined();
});

test("either system's low memory can trigger pressure; unknown readings do not hide the other", () => {
  expect(combineAvailableMemory(100, 25)).toBe(25);
  expect(combineAvailableMemory(25, 100)).toBe(25);
  expect(combineAvailableMemory(100, undefined)).toBe(100);
  expect(combineAvailableMemory(undefined, 25)).toBe(25);
  expect(combineAvailableMemory(undefined, undefined)).toBeUndefined();
});

test("reads pid, parent and resident size from /proc/<pid>/status", () => {
  expect(parseProcStatus("Name:\tx\nPid:\t42\nPPid:\t7\nVmRSS:\t  1500 kB\n")).toEqual({
    pid: 42,
    parent: 7,
    rssBytes: 1500 * 1024,
  });
  // A kernel thread has no resident size.
  expect(parseProcStatus("Pid:\t2\nPPid:\t0\n")?.rssBytes).toBe(0);
});

test("reads ps output with kilobyte sizes", () => {
  expect(parsePsTable("  10     1   100\n  11    10   200\n\n")).toEqual([
    { pid: 10, parent: 1, rssBytes: 100 * 1024 },
    { pid: 11, parent: 10, rssBytes: 200 * 1024 },
  ]);
});

test("sums a process with all its descendants and nothing else", () => {
  const rows = [
    { pid: 1, parent: 0, rssBytes: 1000 },
    { pid: 10, parent: 1, rssBytes: 100 },
    { pid: 11, parent: 10, rssBytes: 20 },
    { pid: 12, parent: 10, rssBytes: 3 },
    { pid: 20, parent: 1, rssBytes: 5000 },
  ];
  expect(sumTree(rows, 10)).toBe(123);
  expect(sumTree(rows, 99)).toBeUndefined();
});

test.runIf(process.platform === "linux")("measures this process and the machine", async () => {
  expect(await processTreeRss(process.pid)).toBeGreaterThan(10 * 1024 * 1024);
  expect(await availableMemoryBytes()).toBeGreaterThan(0);
});
