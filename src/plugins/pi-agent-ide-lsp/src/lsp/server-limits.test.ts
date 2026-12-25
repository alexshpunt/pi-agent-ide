import { expect, test } from "vitest";

import {
  defaultLspServerLimits,
  lspServerLimits,
  sharedServerLimits,
  splitIdleTotal,
} from "./server-limits.ts";

const GIGABYTE = 1024 ** 3;

test("defaults: two rust-analyzers, five idle minutes, 3 GB free, 8 GB restart", () => {
  const limits = defaultLspServerLimits();
  expect(limits.maxInstances["rust-analyzer"]).toBe(2);
  expect(limits.idleTotalMs["rust-analyzer"]).toBe(5 * 60_000);
  expect(limits.lowAvailableBytes).toBe(3 * GIGABYTE);
  expect(limits.restartRssBytes).toBe(8 * GIGABYTE);
});

test("settings override the defaults, and 0 turns a limit off", () => {
  const limits = lspServerLimits({
    rustAnalyzerMaxInstances: "0",
    rustAnalyzerIdleMinutes: "1.5",
    typescriptMaxInstances: "0",
    lowMemoryGigabytes: "0",
    restartMemoryGigabytes: "16",
  });
  expect(limits.idleTotalMs["rust-analyzer"]).toBe(90_000);
  expect(limits.restartRssBytes).toBe(16 * GIGABYTE);
  const shared = sharedServerLimits(limits, "rust-analyzer");
  expect(shared.maxInstances).toBeUndefined();
  expect(shared.lowAvailableBytes).toBe(0);
  expect(sharedServerLimits(limits, "typescript-language-server").maxInstances).toBeUndefined();
});

test("only servers with a configured limit get an instance maximum", () => {
  const limits = defaultLspServerLimits();
  expect(sharedServerLimits(limits, "rust-analyzer").maxInstances).toBe(2);
  expect(sharedServerLimits(limits, "gopls").maxInstances).toBeUndefined();
  expect(sharedServerLimits(limits, "typescript-language-server").maxInstances).toBe(4);
});

test("an edit's diagnostics neither wait for a TypeScript slot nor evict a server in use", () => {
  const limits = defaultLspServerLimits();
  const request = { idleTimeoutMs: 90_000 };
  const typescript = "typescript-language-server";
  expect(sharedServerLimits(limits, typescript, { ...request, diagnostics: true })).toMatchObject({
    waitMs: 0,
    evictIdleMs: 90_000,
    pressureIdleMs: 90_000,
  });
  // Another request waits and may take any server that no request is using.
  const search = sharedServerLimits(limits, typescript, request);
  expect(search.waitMs).toBeGreaterThan(0);
  expect(search.evictIdleMs).toBeUndefined();
  expect(search.pressureIdleMs).toBe(90_000);
  // Other servers keep waiting and yield to memory pressure as before.
  const rust = sharedServerLimits(limits, "rust-analyzer", { ...request, diagnostics: true });
  expect(rust.waitMs).toBeGreaterThan(0);
  expect(rust.evictIdleMs).toBeUndefined();
  expect(rust.pressureIdleMs).toBeUndefined();
});

test.each([
  [{ rustAnalyzerMaxInstances: "1.5" }, /max-instances/u],
  [{ rustAnalyzerMaxInstances: "-1" }, /max-instances/u],
  [{ rustAnalyzerIdleMinutes: "0" }, /rust-analyzer\.idle-timeout/u],
  [{ typescriptMaxInstances: "many" }, /typescript\.max-instances/u],
  [{ lowMemoryGigabytes: "lots" }, /low-memory-threshold/u],
  [{ restartMemoryGigabytes: "-2" }, /restart-above-memory/u],
])("rejects %j", (values, message) => {
  expect(() =>
    lspServerLimits({
      rustAnalyzerMaxInstances: "",
      rustAnalyzerIdleMinutes: "",
      typescriptMaxInstances: "",
      lowMemoryGigabytes: "",
      restartMemoryGigabytes: "",
      ...values,
    }),
  ).toThrow(message);
});

test("the session release and the host linger add up to the total", () => {
  for (const total of [300_000, 90_000, 1001, 2]) {
    const { sessionMs, lingerMs } = splitIdleTotal(total);
    expect(sessionMs + lingerMs).toBe(total);
  }
});
