import { expect, it } from "vitest";
import { advanceUnheard, cancelUnheard } from "#github/broker/unheard.ts";
import type { BrokerState } from "#github/broker/store.ts";

it("escalates an unheard deploy failure even when unrelated CI becomes green", () => {
  const state: BrokerState = {
    version: 1,
    branches: {},
    pending: [
      {
        type: "ci",
        id: "deploy",
        project: "p1",
        message: "fixture",
        kind: "red",
        source: "deploy",
        repository: "acme/repo",
      },
    ],
  };
  advanceUnheard(state, () => false, 0);
  cancelUnheard(state, "p1", "acme/repo");
  const result = advanceUnheard(state, () => false, 120_000);
  expect(result.notices).toHaveLength(1);
  expect(result.notices[0]).toMatchObject({ type: "ci", project: ":alarms" });
  expect(state.pending[0].unheardCancelled).not.toBe(true);
});
it("does not escalate a skipped deploy as an unheard failure", () => {
  const state: BrokerState = {
    version: 1,
    branches: {},
    pending: [
      {
        type: "ci",
        id: "deploy",
        project: "p1",
        message: "fixture",
        kind: "skipped",
        source: "deploy",
        repository: "acme/repo",
      },
    ],
  };
  advanceUnheard(state, () => false, 0);
  expect(advanceUnheard(state, () => false, 120_000).notices).toHaveLength(0);
  expect(state.pending[0].unheardSince).toBeUndefined();
});
