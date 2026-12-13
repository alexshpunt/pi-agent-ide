import { afterEach, describe, expect, it, vi } from "vitest";
import {
  advanceUnheard,
  cancelUnheard,
  clearReceiverAlarms,
  migratePending,
} from "#github/broker/unheard.ts";
import type { BrokerState, PendingCi } from "#github/broker/store.ts";

function state(): BrokerState {
  const red: PendingCi = {
    type: "ci",
    id: "red-1",
    project: "project-a",
    message: "fixture",
    kind: "red",
    repository: "owner/repo",
  };
  return { version: 1, branches: {}, pending: [red] };
}
afterEach(() => vi.useRealTimers());

describe("unheard CI red", () => {
  it("keeps the original and sends one alarm after two minutes without a listener", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const data = state();
    expect(advanceUnheard(data, () => false).notices).toHaveLength(0);
    vi.setSystemTime(119_999);
    expect(advanceUnheard(data, () => false).notices).toHaveLength(0);
    vi.setSystemTime(120_000);
    const notices = advanceUnheard(data, () => false).notices;
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ type: "ci", project: ":alarms" });
    expect(notices[0].message).toContain("owner/repo");
    expect(notices[0].message).toContain("project-a");
    expect(data.pending.map((event) => event.id)).toContain("red-1");
    vi.setSystemTime(500_000);
    expect(advanceUnheard(data, () => false).notices).toHaveLength(0);
  });

  it("restarts the interval when a listener connects and then leaves", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const data = state();
    advanceUnheard(data, () => false);
    vi.setSystemTime(100_000);
    advanceUnheard(data, () => true);
    vi.setSystemTime(110_000);
    advanceUnheard(data, () => false);
    vi.setSystemTime(229_999);
    expect(advanceUnheard(data, () => false).notices).toHaveLength(0);
    vi.setSystemTime(230_000);
    expect(advanceUnheard(data, () => false).notices).toHaveLength(1);
  });

  it("cancels the timer on recovery without dropping the pending red", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const data = state();
    advanceUnheard(data, () => false);
    cancelUnheard(data, "project-a", "owner/repo");
    vi.setSystemTime(120_000);
    expect(advanceUnheard(data, () => false).notices).toHaveLength(0);
    expect(data.pending.map((event) => event.id)).toEqual(["red-1"]);
  });

  it("keeps unheard-red alarms when receiver connectivity recovers", () => {
    const data = state();
    data.pending.push(
      { type: "ci", id: "notice", project: ":alarms", message: "fixture unheard red" },
      {
        type: "ci",
        id: "down",
        project: ":alarms",
        message: "fixture outage",
        alarmSource: "receiver",
      },
    );
    clearReceiverAlarms(data);
    expect(data.pending.map((event) => event.id)).toEqual(["red-1", "notice"]);
  });

  it("migrates existing pending reds and respects a later pending green", () => {
    const data: BrokerState = {
      version: 1,
      branches: {},
      pending: [
        { type: "ci", id: "old-red", project: "p1", message: "CI red: owner/repo main\nfixture" },
        {
          type: "ci",
          id: "old-green",
          project: "p1",
          message: "CI green again: owner/repo main\nfixture",
        },
        {
          type: "ci",
          id: "old-red-2",
          project: "p2",
          message: "CI red: owner/other main\nfixture",
        },
      ],
    };
    expect(migratePending(data)).toBe(true);
    expect(data.pending[0]).toMatchObject({
      kind: "red",
      repository: "owner/repo",
      unheardCancelled: true,
    });
    expect(data.pending[2]).toMatchObject({ kind: "red", repository: "owner/other" });
    expect(migratePending(data)).toBe(false);
  });
});
