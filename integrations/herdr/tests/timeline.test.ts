import { describe, expect, it } from "vitest";
import {
  agentStatusOf,
  statusOf,
  renderTimeline,
  ReadCursor,
  cut,
  budgetValue,
  pendingVerdict,
  type Inspection,
} from "#herdr/timeline.ts";

const reply = "Reply fixture: beginning\n" + "context ".repeat(500) + "\nReply fixture: end";
const inspection = (extra: Partial<Inspection> = {}): Inspection => ({
  terminal: "t7",
  name: "fixture-agent",
  state: "live",
  pid: 42,
  session: "target-A",
  inspection: {
    busy: false,
    failed: false,
    omitted: { calls: 0, reasoning: 0 },
    events: [
      { kind: "reply", at: "2026-11-16T01:00:00Z", text: reply },
      { kind: "reasoning", at: "2026-11-16T01:01:00Z", text: "reason-fixture" },
      {
        kind: "call",
        at: "2026-11-16T01:02:00Z",
        tool: "fixture-tool",
        summary: "fixture-path",
        state: "running",
      },
    ],
  },
  ...extra,
});

describe("agent timeline", () => {
  it.each([
    [{ kind: "code", code: 36 }, "36"],
    [{ kind: "signal", signal: 9 }, "9"],
    [{ kind: "agent", terminal: "fixture/t8", session: "closer-session", at: 1234 }, "fixture/t8"],
  ] as const)("uses the exit observation instead of the dying Pi's error: %s", (exit, detail) => {
    const value = inspection({ state: "finished", exit });
    value.inspection.lastError = "stale-error-fixture";
    expect(renderTimeline(value, 500)).toContain(detail);
    expect(renderTimeline(value, 500)).not.toContain("stale-error-fixture");
    delete value.exit;
    expect(renderTimeline(value, 500)).toContain("stale-error-fixture");
  });
  it.each(["asleep", "waking"])("shows %s independently of the retained Pi status", (state) => {
    const slept_at = Date.parse("2026-11-17T10:00:00Z");
    const value = inspection({ state, status: "done", slept_at });
    expect(agentStatusOf(value)).toBe(state);
    expect(statusOf(value)).toBe(state);
    const text = renderTimeline(value, 500);
    expect(text).toContain(`status: ${state}`);
    expect(text).toContain("idle");
    expect(text).toContain(new Date(slept_at).toISOString());
  });
  it("renders registered wake sources within the budget and distinguishes an older snapshot", () => {
    const value = inspection();
    const startedAt = Date.now() - 31 * 60_000 - 5_000;
    value.inspection.pending = [
      {
        kind: "shell",
        summary: "cargo fixture · /fixture",
        state: "running",
        wakes: true,
        wakeOn: "fixture-event",
        startedAt,
      },
    ];
    const text = renderTimeline(value, 500);
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text).toContain("cargo fixture");
    expect(text).toContain("fixture-event");
    expect(text).toMatch(/ · 31m · /u);
    expect(text).not.toContain(new Date(startedAt).toISOString().slice(0, 10));
    expect(pendingVerdict(value)).toMatch(/1 wake source/u);
    expect(pendingVerdict(value)).not.toContain("cargo fixture");
    expect(pendingVerdict(value, true)).toContain("cargo fixture");
    value.inspection.pending[0].wakes = null;
    const unknown = pendingVerdict(value);
    value.inspection.pending = [];
    const empty = pendingVerdict(value);
    expect(unknown).not.toBe(empty);
    delete value.inspection.pending;
    expect(pendingVerdict(value)).not.toBe(empty);
  });
  it("renders the launch age of a followed helper from its stable timestamp", () => {
    const value = inspection();
    const launched = Date.now() - 105 * 60_000;
    value.inspection.pending = [
      {
        kind: "subagent",
        summary: `fixture · herdr:t9 (started at ${new Date(launched).toISOString()})`,
        state: "asleep",
        wakes: false,
        startedAt: Date.now() - 2000,
      },
    ];
    const text = renderTimeline(value, 3000);
    expect(text).toContain("fixture · herdr:t9 (started 105m ago)");
    expect(text).not.toContain(new Date(launched).toISOString());
  });

  it("leaves out the pending field when nothing is pending", () => {
    const value = inspection();
    value.inspection.pending = [];
    expect(
      renderTimeline(value, 3000)
        .split("\n")
        .some((line) => line.startsWith("pending:")),
    ).toBe(false);
  });
  it("gives a question verdict without repeating the question the timeline shows", () => {
    const value = inspection();
    value.inspection.pending = [];
    value.inspection.pendingQuestion = "question-fixture";
    expect(pendingVerdict(value)).not.toContain("question-fixture");
    expect(pendingVerdict(value, true)).toContain("question-fixture");
    expect(renderTimeline(value, 3000)).toContain("question-fixture");
  });

  describe("recorded error", () => {
    const errorLine = (text: string) => text.split("\n").find((line) => line.startsWith("error: "));
    const idle = (events: Inspection["inspection"]["events"], calls = 0) => {
      const value = inspection();
      value.inspection.events = events;
      value.inspection.omitted.calls = calls;
      value.inspection.lastError = "error-fixture";
      return value;
    };
    const replied = { kind: "reply", at: "2026-11-16T01:00:00Z", text: "reply-fixture" } as const;
    const failedCall = {
      kind: "call",
      at: "2026-11-16T01:01:00Z",
      tool: "fixture-tool",
      summary: "fixture-path",
      state: "failed",
    } as const;

    it("is left out of an idle stop once the reader has it and the reply came after it", () => {
      const text = renderTimeline(idle([replied]), 3000, { error: true });
      expect(errorLine(text)).toBeUndefined();
      expect(text).toContain("reply-fixture");
    });
    it("is shown once when it is new to the reader, even after a reply", () => {
      expect(errorLine(renderTimeline(idle([replied]), 3000))).toContain("error-fixture");
    });
    it.each([
      ["a failed call follows the reply", idle([replied, failedCall])],
      ["Herdr omitted calls after the reply", idle([replied], 2)],
      ["there is no reply", idle([])],
    ])("is shown again on an idle stop when %s", (_case, value) => {
      expect(errorLine(renderTimeline(value, 3000, { error: true }))).toContain("error-fixture");
    });
    it("is shown again on an error stop even after a reply", () => {
      const value = idle([replied]);
      value.inspection.failed = true;
      expect(errorLine(renderTimeline(value, 3000, { error: true }))).toContain("error-fixture");
    });
    it("is cut to about 300 characters, keeping both ends", () => {
      const value = idle([]);
      value.inspection.lastError = "error-head " + "e".repeat(5000) + " error-tail";
      const line = errorLine(renderTimeline(value, 20000)) ?? "";
      expect(line.length).toBeLessThanOrEqual("error: ".length + 300);
      expect(line).toContain("error-head");
      expect(line).toContain("error-tail");
    });
  });
  it.each([
    ["user", "stopped by user"],
    ["shutdown", "interrupted by shutdown"],
    [undefined, "interrupted"],
  ] as const)(
    "classifies an abort with source %s and clears it while working",
    (source, status) => {
      const value = inspection();
      value.inspection.aborted = true;
      if (source) value.inspection.abortSource = source;
      expect(statusOf(value)).toBe(status);
      expect(renderTimeline(value, 3000)).toContain(status);
      if (!source) expect(renderTimeline(value, 3000)).not.toContain("stopped by user");
      value.inspection.busy = true;
      expect(statusOf(value)).toBe("working");
    },
  );
  it("maps list status and lifecycle into the timeline vocabulary", () => {
    for (const [status, expected] of [
      ["working", "working"],
      ["blocked", "waiting"],
      ["error", "error"],
      ["done", "idle"],
      ["idle", "idle"],
      ["exited", "exited"],
      [undefined, "idle"],
    ]) {
      expect(agentStatusOf({ state: "live", status })).toBe(expected);
    }
    expect(agentStatusOf({ state: "ended", status: "working" })).toBe("exited");
    expect(agentStatusOf({ state: "live", status: "working", exited: true })).toBe("exited");
  });
  it("applies lifecycle, question, busy and failure priority", () => {
    const value = inspection();
    expect(statusOf(value)).toBe("idle");
    value.inspection.failed = true;
    expect(statusOf(value)).toBe("error");
    value.inspection.busy = true;
    expect(statusOf(value)).toBe("working");
    value.inspection.pendingQuestion = "question-fixture";
    expect(statusOf(value)).toBe("waiting");
    expect(statusOf({ ...value, status: "exited" })).toBe("exited");
    value.state = "exited";
    expect(statusOf(value)).toBe("exited");
  });
  it("preserves multiline reply data and chronological steps when they fit", () => {
    const text = renderTimeline(inspection(), 10000);
    expect(text).toContain(reply);
    expect(text.indexOf("reason-fixture")).toBeGreaterThan(text.indexOf("Reply fixture: end"));
    expect(text.indexOf("fixture-tool")).toBeGreaterThan(text.indexOf("reason-fixture"));
  });
  it("cuts idle steps before the reply, retaining both reply ends", () => {
    const text = renderTimeline(inspection(), 500);
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text).not.toContain("fixture-tool");
    expect(text).not.toContain("reason-fixture");
    expect(text).toContain("Reply fixture: beginning");
    expect(text).toContain("Reply fixture: end");
  });
  it("retains current work at the minimum timeline budget", () => {
    const value = inspection();
    value.inspection.busy = true;
    const text = renderTimeline(value, 500);
    expect(text.length).toBeLessThanOrEqual(500);
    for (const marker of [
      "reason-fixture",
      "fixture-tool",
      "Reply fixture: beginning",
      "Reply fixture: end",
    ])
      expect(text).toContain(marker);
  });
  it("keeps current work ahead of an older long reply", () => {
    const value = inspection();
    value.inspection.busy = true;
    const text = renderTimeline(value, 1000);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toContain("fixture-tool");
    expect(text).toContain("reason-fixture");
    expect(text).toContain("Reply fixture: end");
    expect(text).not.toContain(reply);
  });
  it("preserves question, options and error when the timeline is reduced", () => {
    const value = inspection();
    value.inspection.pendingQuestion = "question-fixture\noption-fixture";
    value.inspection.lastError = "error-fixture";
    const text = renderTimeline(value, 500);
    for (const fixture of ["question-fixture", "option-fixture", "error-fixture", "fixture-agent"])
      expect(text).toContain(fixture);
    expect(text.length).toBeLessThanOrEqual(500);
  });
  it("bounds oversized mandatory fields and removes terminal control sequences", () => {
    const value = inspection({ name: "name-head" + "n".repeat(1000) + "name-tail" });
    value.inspection.pendingQuestion =
      "\u001b[31mquestion-head" + "q".repeat(12000) + "question-tail\u001b[0m";
    value.inspection.lastError = "error-head" + "e".repeat(12000) + "error-tail";
    const rendered = renderTimeline(value, 500);
    expect(rendered.length).toBeLessThanOrEqual(500);
    for (const marker of [
      "name-head",
      "name-tail",
      "question-head",
      "question-tail",
      "error-head",
      "error-tail",
    ])
      expect(rendered).toContain(marker);
    expect(rendered).not.toContain("\u001b");
  });
  it("keeps cut Unicode well-formed and validates the configured budget bounds", () => {
    const input = "🧪".repeat(1000);
    for (const ceiling of [40, 41, 150, 500]) {
      const output = cut(input, ceiling);
      expect(output.length).toBeLessThanOrEqual(ceiling);
      expect(output).not.toMatch(/[\uD800-\uDFFF]/u);
    }
    for (const valid of ["500", "3000", "20000"]) expect(budgetValue(valid)).toBe(Number(valid));
    for (const invalid of ["499", "20001", "3.5", " 500", "", undefined, 500])
      expect(() => budgetValue(invalid)).toThrow(Error);
  });
  it("omits repeated replies only for the same owner, terminal and target identity", () => {
    const cursor = new ReadCursor();
    const value = inspection();
    expect(cursor.unchanged("owner-A", value)).toBe(false);
    cursor.record("owner-A", value);
    expect(cursor.unchanged("owner-A", value)).toBe(true);
    expect(cursor.unchanged("owner-B", value)).toBe(false);
    expect(cursor.unchanged("owner-A", { ...value, session: "target-B" })).toBe(false);
    expect(cursor.identity("owner-A", "t7")).toEqual({ pid: 42, session: "target-A" });
    value.inspection.events[0] = {
      kind: "reply",
      at: "2026-11-16T01:00:00Z",
      text: "changed-fixture",
    };
    expect(cursor.unchanged("owner-A", value)).toBe(false);
  });
  it("knows an error only from the same owner's earlier read of the same session", () => {
    const cursor = new ReadCursor();
    const value = inspection();
    value.inspection.lastError = "error-fixture";
    expect(cursor.seen("owner-A", value).error).toBe(false);
    cursor.record("owner-A", value);
    expect(cursor.seen("owner-A", value).error).toBe(true);
    expect(cursor.seen("owner-B", value).error).toBe(false);
    expect(cursor.seen("owner-A", { ...value, session: "target-B" }).error).toBe(false);
    value.inspection.lastError = "other-error-fixture";
    expect(cursor.seen("owner-A", value).error).toBe(false);
  });
});
