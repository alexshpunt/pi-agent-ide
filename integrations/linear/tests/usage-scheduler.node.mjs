/// <reference types="node" />
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { createLinearUsageScheduler } from "#linear/usage-scheduler.ts";

void test("the session probes in the background without overlap and stops on shutdown", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  /** @type {AbortSignal[]} */
  const calls = [];
  /** @type {() => void} */
  let finish;
  const pending = new Promise(
    /** @param {(value?: void) => void} resolve */ (resolve) => {
      finish = resolve;
    },
  );
  const scheduler = createLinearUsageScheduler(async (signal) => {
    calls.push(signal);
    await pending;
  });
  try {
    scheduler.start();
    assert.equal(calls.length, 0);
    mock.timers.tick(30_000);
    await Promise.resolve();
    assert.equal(calls.length, 1);
    mock.timers.tick(600_000);
    await Promise.resolve();
    assert.equal(calls.length, 1);
    scheduler.stop();
    assert.equal(calls[0].aborted, true);
    finish();
    await pending;
    await Promise.resolve();
    mock.timers.tick(600_000);
    await Promise.resolve();
    assert.equal(calls.length, 1);
  } finally {
    scheduler.stop();
    mock.timers.reset();
  }
});

void test("probe failures do not stop later measurements or keep a stopped session alive", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const scheduler = createLinearUsageScheduler(async () => {
    calls++;
    throw new Error("probe failed");
  });
  try {
    scheduler.start();
    mock.timers.tick(30_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(calls, 1);
    mock.timers.tick(300_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(calls, 2);
    scheduler.stop();
    mock.timers.tick(300_000);
    assert.equal(calls, 2);
  } finally {
    scheduler.stop();
    mock.timers.reset();
  }
});
