import { describe, expect, it } from "vitest";
import { enterStatus, helperPendingItem, type FollowedHelper } from "#herdr/pending.ts";

const MINUTE = 60_000;
const NOW = 1_000_000_000_000;

const helper = (extra: Partial<FollowedHelper> = {}): FollowedHelper => ({
  kind: "subagent",
  name: "builder",
  startedAt: NOW - 105 * MINUTE,
  status: "idle",
  statusSince: NOW - 2 * MINUTE,
  wakes: null,
  ...extra,
});

describe("pending item of a followed helper", () => {
  it("counts its age from the last status change and shows the launch age beside the address", () => {
    const item = helperPendingItem(helper(), "herdr:laptop/t9");
    expect(item.startedAt).toBe(NOW - 2 * MINUTE);
    expect(item.state).toBe("idle");
    expect(item.summary).toContain(new Date(NOW - 105 * MINUTE).toISOString());
  });

  it("reports a stop that just happened as young, whatever the helper's age", () => {
    const item = helperPendingItem(helper({ statusSince: NOW - 3000 }), "herdr:t9");
    expect(NOW - item.startedAt).toBe(3000);
    expect(item.summary).toContain(new Date(NOW - 105 * MINUTE).toISOString());
  });

  it("passes the wake verdict through", () => {
    expect(helperPendingItem(helper({ wakes: true }), "herdr:t9")).toMatchObject({
      wakes: true,
      wakeOn: "its next stop",
    });
  });
});

describe("status start", () => {
  it("restarts the age when the status changes and keeps it when the status repeats", () => {
    const state = { status: "working", statusSince: 10 };
    enterStatus(state, "working", 50);
    expect(state).toEqual({ status: "working", statusSince: 10 });
    enterStatus(state, "idle", 60);
    expect(state).toEqual({ status: "idle", statusSince: 60 });
    enterStatus(state, "idle", 90);
    expect(state.statusSince).toBe(60);
  });
});
