import { describe, expect, it } from "vitest";
import {
  emptyCiState,
  processCiRun,
  provesGreen,
  reconcileCiState,
  type CiRun,
  type CiState,
} from "#github/broker/ci-state.ts";

function run(overrides: Partial<CiRun> = {}): CiRun {
  return {
    workflowId: "ci",
    runId: 1,
    runAttempt: 1,
    createdAt: "2026-01-01T00:00:00Z",
    event: "push",
    status: "completed",
    conclusion: "success",
    headSha: "a",
    jobs: [],
    ...overrides,
  };
}

const failed = (name: string) => ({ name, conclusion: "failure" });

describe("working branch CI state", () => {
  it("notifies on red, new failing jobs and green again, but not repeated red", () => {
    let state = emptyCiState();
    const green = processCiRun(state, run());
    expect(green.transition).toBeNull();
    state = green.state;
    const red = processCiRun(
      state,
      run({ runId: 2, conclusion: "failure", jobs: [failed("test")] }),
    );
    expect(red.transition?.kind).toBe("red");
    expect(red.transition?.newFailures.map((job) => job.name)).toEqual(["test"]);
    const same = processCiRun(
      red.state,
      run({ runId: 3, conclusion: "failure", jobs: [failed("test")] }),
    );
    expect(same.transition).toBeNull();
    const more = processCiRun(
      same.state,
      run({ runId: 4, conclusion: "failure", jobs: [failed("test"), failed("lint")] }),
    );
    expect(more.transition?.kind).toBe("red");
    expect(more.transition?.newFailures.map((job) => job.name)).toEqual(["lint"]);
    const fixed = processCiRun(more.state, run({ runId: 5 }));
    expect(fixed.transition?.kind).toBe("green");
    expect(fixed.state.status).toBe("green");
  });

  it("aggregates distinct workflows and counts identical job names separately", () => {
    const first = processCiRun(
      emptyCiState(),
      run({ conclusion: "failure", jobs: [failed("test")] }),
    );
    const next = processCiRun(
      first.state,
      run({ workflowId: "other", runId: 2, conclusion: "failure", jobs: [failed("test")] }),
    );
    expect(next.transition?.newFailures).toMatchObject([{ workflowId: "other", name: "test" }]);
    const oneFixed = processCiRun(next.state, run({ runId: 3 }));
    expect(oneFixed.state.status).toBe("red");
    expect(oneFixed.transition).toBeNull();
    expect(
      processCiRun(oneFixed.state, run({ workflowId: "other", runId: 4 })).transition?.kind,
    ).toBe("green");
  });

  it("ignores non-push, incomplete, cancelled and skipped runs and non-blocking failures", () => {
    const red = processCiRun(
      emptyCiState(),
      run({ conclusion: "failure", jobs: [failed("test")] }),
    ).state;
    for (const overrides of [
      { event: "schedule" },
      { status: "in_progress" },
      { conclusion: "cancelled" },
      { conclusion: "skipped" },
      { conclusion: "neutral" },
      { conclusion: "action_required" },
    ]) {
      const result = processCiRun(red, run({ runId: 2, ...overrides }));
      expect(result.state).toEqual(red);
      expect(result.transition).toBeNull();
    }
    const nonBlocking = processCiRun(
      red,
      run({ runId: 3, conclusion: "failure", jobs: [failed("non-blocking lint / node 24")] }),
    );
    expect(nonBlocking.transition?.kind).toBe("green");
  });

  it("uses run creation order, attempt order and ignores duplicate deliveries", () => {
    const newer = run({
      runId: 20,
      createdAt: "2026-01-02T00:00:00Z",
      conclusion: "failure",
      jobs: [failed("test")],
    });
    const red = processCiRun(emptyCiState(), newer).state;
    expect(processCiRun(red, newer).transition).toBeNull();
    expect(processCiRun(red, run({ runId: 100 })).state).toEqual(red);
    const retried = processCiRun(red, { ...newer, runAttempt: 2, conclusion: "success", jobs: [] });
    expect(retried.transition?.kind).toBe("green");
    expect(processCiRun(retried.state, newer).state).toEqual(retried.state);
  });

  it("reconciles an unordered snapshot atomically and round trips state through JSON", () => {
    const initial = processCiRun(
      emptyCiState(),
      run({ conclusion: "failure", jobs: [failed("test")] }),
    ).state;
    const result = reconcileCiState(JSON.parse(JSON.stringify(initial)) as CiState, [
      run({ runId: 3, conclusion: "failure", jobs: [failed("test")] }),
      run({ runId: 2 }),
    ]);
    expect(result.state.status).toBe("red");
    expect(result.transition).toBeNull();
  });

  it("replaces a complete snapshot while retaining newer observed runs", () => {
    const red = processCiRun(
      emptyCiState(),
      run({ workflowId: "removed", conclusion: "failure", jobs: [failed("test")] }),
    ).state;
    const result = reconcileCiState(red, [run({ workflowId: "active", runId: 2 })], true);
    expect(result.transition?.kind).toBe("green");
    expect(result.state.workflows.map((item) => item.workflowId)).toEqual(["active"]);
    const newerRed = processCiRun(
      result.state,
      run({ workflowId: "active", runId: 3, conclusion: "failure", jobs: [failed("test")] }),
    ).state;
    expect(
      reconcileCiState(newerRed, [run({ workflowId: "active", runId: 2 })], true).state.status,
    ).toBe("red");
  });

  it("proves a commit green only when all its runs finished and none was cancelled or failed", () => {
    const passed = run();
    const beside = (overrides: Partial<CiRun>) =>
      provesGreen([passed, run({ workflowId: "other", runId: 2, ...overrides })]);
    expect(provesGreen([passed])).toBe(true);
    expect(beside({ conclusion: "skipped" })).toBe(true);
    expect(beside({ conclusion: "failure", jobs: [failed("non-blocking lint")] })).toBe(true);
    expect(beside({ status: "in_progress", conclusion: null })).toBe(false);
    expect(beside({ conclusion: "cancelled" })).toBe(false);
    expect(beside({ conclusion: "failure", jobs: [failed("test")] })).toBe(false);
    expect(provesGreen([run({ conclusion: "skipped" })])).toBe(false);
    expect(provesGreen([])).toBe(false);
  });

  it("keeps failures with no identified failing jobs visible", () => {
    for (const conclusion of ["failure", "timed_out", "startup_failure"]) {
      const result = processCiRun(emptyCiState(), run({ conclusion, jobs: [] }));
      expect(result.state.status).toBe("red");
      expect(result.transition?.newFailures).toHaveLength(1);
    }
  });
});
