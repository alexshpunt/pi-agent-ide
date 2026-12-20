import { describe, expect, it } from "vitest";
import {
  asksQuestion,
  errorKey,
  stopWake,
  type StopFacts,
  type StopWake,
} from "#herdr/stop-wake.ts";
import type { Inspection, PendingItem } from "#herdr/timeline.ts";

const shell = (wakes: boolean | null): PendingItem => ({
  kind: "shell",
  summary: "shell:ci-watch",
  state: "running",
  wakes,
  ...(wakes ? { wakeOn: "completion" } : {}),
  startedAt: 1,
});

const inspection = (
  extra: Partial<Inspection["inspection"]> = {},
  reply = "Waiting for CI.",
): Inspection => ({
  terminal: "t9",
  name: "helper-fixture",
  state: "live",
  pid: 9,
  session: "helper",
  inspection: {
    busy: false,
    failed: false,
    omitted: { calls: 0, reasoning: 0 },
    events: [{ kind: "reply", at: "2026-12-03T00:00:00Z", text: reply }],
    ...extra,
  },
});

const idle = (value: Inspection, extra: Partial<StopFacts> = {}): StopFacts => ({
  status: "idle",
  final: false,
  wakeFailure: false,
  value,
  ...extra,
});

describe("stop wake decision", () => {
  it("wakes the parent for a shutdown interruption even with another wake source", () => {
    const value = inspection({ aborted: true, abortSource: "shutdown", pending: [shell(true)] });
    expect(stopWake({ ...idle(value), status: "interrupted by shutdown" })).toEqual({
      wake: true,
      reason: "shutdown interruption",
    });
  });
  it.each([
    ["its own background shell", [shell(true)]],
    ["a wake source next to finished work", [shell(false), shell(true)]],
    ["a wake source next to an unknown one", [shell(null), shell(true)]],
  ])("keeps an idle stop with %s quiet", (_name, pending) => {
    expect(stopWake(idle(inspection({ pending })))).toEqual({
      wake: false,
      reason: "wake source",
    });
  });

  it("keeps an idle reminder with a wake source quiet and wakes one with nothing pending", () => {
    // A reminder is decided from the same facts as the stop it follows.
    expect(stopWake(idle(inspection({ pending: [shell(true)] }))).wake).toBe(false);
    expect(stopWake(idle(inspection({ pending: [shell(false)] })))).toEqual({
      wake: true,
      reason: "nothing pending",
    });
  });

  it("keeps a helper waiting for the user's answer to a form quiet", () => {
    const value = inspection({ pendingQuestion: "Accept the task?", pending: [] });
    expect(stopWake({ ...idle(value), status: "waiting" })).toEqual({
      wake: false,
      reason: "waits for user",
    });
  });

  it.each([
    ["nothing pending", { pending: [] }, "nothing pending"],
    ["no wake source", { pending: [shell(false)] }, "nothing pending"],
    ["an unknown snapshot", {}, "pending unknown"],
    ["only unknown wake status", { pending: [shell(null)] }, "pending unknown"],
    ["omitted pending items", { pending: [shell(false)], pendingOmitted: 2 }, "pending unknown"],
  ] satisfies [string, Partial<Inspection["inspection"]>, StopWake["reason"]][])(
    "wakes the parent for an idle stop with %s",
    (_name, extra, reason) => {
      expect(stopWake(idle(inspection(extra)))).toEqual({ wake: true, reason });
    },
  );

  it("keeps a stop with the user quiet while preserving exits and wake failures", () => {
    const value = inspection({ withUser: true, failed: true, lastError: "model failed" });
    expect(stopWake({ ...idle(value), status: "with user", withUser: true })).toEqual({
      wake: false,
      reason: "with user",
    });
    expect(stopWake({ ...idle(value), status: "with user", withUser: true, final: true })).toEqual({
      wake: true,
      reason: "exited",
    });
    expect(
      stopWake({ ...idle(value), status: "with user", withUser: true, wakeFailure: true }),
    ).toEqual({ wake: true, reason: "wake failure" });
  });

  it("wakes the parent for an error stop even with a wake source", () => {
    const value = inspection({ failed: true, lastError: "model failed", pending: [shell(true)] });
    expect(stopWake({ ...idle(value), status: "error" })).toEqual({ wake: true, reason: "error" });
  });

  it.each([
    ["exited", { status: "exited", final: false }],
    ["closed", { status: "exited", final: true }],
  ] as const)("wakes the parent when the helper %s", (_name, extra) => {
    expect(stopWake({ ...idle(inspection({ pending: [shell(true)] })), ...extra })).toEqual({
      wake: true,
      reason: "exited",
    });
  });

  it("wakes the parent for a failed wake", () => {
    expect(
      stopWake({
        ...idle(inspection({ pending: [shell(true)] })),
        status: "asleep",
        wakeFailure: true,
      }),
    ).toEqual({ wake: true, reason: "wake failure" });
  });

  it("wakes the parent when the helper asks it a question despite a wake source", () => {
    const value = inspection(
      { pending: [shell(true)] },
      "CI runs. Should I also cover the logout path?",
    );
    expect(stopWake(idle(value))).toEqual({ wake: true, reason: "question" });
  });

  it.each([
    ["a plain line", "Status: done\nThe fix is merged."],
    ["bold with a period", "**Status: done.** Two defects block the contract."],
    ["bold label only", "**Status:** done\nThe fix is merged."],
    ["a later line", "Result below.\n\nStatus: Done"],
  ])("wakes the parent for a reply that reports done (%s) despite a wake source", (_n, reply) => {
    const value = inspection({ pending: [shell(true)] }, reply);
    expect(stopWake(idle(value))).toEqual({ wake: true, reason: "reported done" });
  });

  it.each([
    ["waiting", "Status: waiting\nThe build runs; the watcher wakes me."],
    ["done only in prose", "The build is done soon, status: running."],
    ["a done word after the label", "Status: not done yet."],
  ])("keeps a wake-source stop quiet when the reply says %s", (_n, reply) => {
    const value = inspection({ pending: [shell(true)] }, reply);
    expect(stopWake(idle(value))).toEqual({ wake: false, reason: "wake source" });
  });

  it("keeps a helper that reports done but waits for the user's answer quiet", () => {
    const value = inspection({ pending: [] }, "Status: done");
    expect(stopWake({ ...idle(value), status: "waiting" }).wake).toBe(false);
  });

  it.each([
    ["a failed shell", { ...shell(false), state: "failed, exit 1", endedAt: 5 }, "nothing pending"],
    [
      "a finished shell",
      { ...shell(false), state: "finished, exit 0", endedAt: 5 },
      "nothing pending",
    ],
    ["an item of unknown wake status", shell(null), "pending unknown"],
  ] satisfies [string, PendingItem, StopWake["reason"]][])(
    "wakes the parent when the only pending item is %s",
    (_name, item, reason) => {
      expect(stopWake(idle(inspection({ pending: [item] })))).toEqual({ wake: true, reason });
    },
  );

  it("decides each stop from its own pending work, not from the earlier waiting stop", () => {
    const stops: [string, Partial<Inspection["inspection"]>, string, boolean][] = [
      ["first wait", { pending: [shell(true)] }, "Building.", false],
      ["second wait", { pending: [shell(true)] }, "Still building.", false],
      [
        "watcher failed",
        { pending: [{ ...shell(false), state: "failed", endedAt: 9 }] },
        "x",
        true,
      ],
      ["snapshot lost", {}, "Result ready.", true],
      ["final", { pending: [] }, "Status: done", true],
    ];
    expect(stops.map(([, extra, reply]) => stopWake(idle(inspection(extra, reply))).wake)).toEqual(
      stops.map(([, , , wake]) => wake),
    );
  });

  it("wakes the parent once for a new error and keeps a reported one quiet", () => {
    const value = inspection({ lastError: "edit failed", pending: [shell(true)] });
    expect(stopWake(idle(value))).toEqual({ wake: true, reason: "new error" });
    expect(stopWake(idle(value, { reportedError: errorKey(value) }))).toEqual({
      wake: false,
      reason: "wake source",
    });
    const other = inspection({ lastError: "another failure", pending: [shell(true)] });
    expect(stopWake(idle(other, { reportedError: errorKey(value) })).reason).toBe("new error");
  });
});

describe("question in a helper reply", () => {
  it.each([
    "Should I merge it?",
    "Merge now? Or wait for review.",
    "Can I proceed (yes/no)?",
    "Нужно ли обновить core?",
    "**Question:** keep the old API?**",
  ])("finds the question in %j", (reply) => {
    expect(asksQuestion(reply)).toBe(true);
  });

  it.each([
    "CI runs; the watcher wakes me.",
    "See https://example.test/run?id=4 for the log.",
    "The filter `a?b` matched nothing.",
    "```\nwhat?\n```\nDone.",
    "",
  ])("ignores %j", (reply) => {
    expect(asksQuestion(reply)).toBe(false);
  });
});
