import { describe, expect, it } from "vitest";
import { idleReminder, stopHead, stopHint, type StopFrame } from "#herdr/stop-notice.ts";
import type { Inspection, PendingItem } from "#herdr/timeline.ts";

const shell = (summary: string): PendingItem => ({
  kind: "shell",
  summary,
  state: "running",
  wakes: true,
  startedAt: Date.now() - 5 * 60_000,
});
const helper = (pending: PendingItem[] = []): Inspection => ({
  terminal: "laptop/t9",
  name: "helper-fixture",
  state: "live",
  pid: 7,
  session: "helper-session",
  inspection: {
    busy: false,
    failed: false,
    pending,
    omitted: { calls: 0, reasoning: 0 },
    events: [{ kind: "reply", at: "2026-12-03T10:00:00Z", text: "reply-fixture" }],
  },
});
const frame = (extra: Partial<StopFrame> = {}): StopFrame => ({
  kind: "subagent",
  source: "herdr:laptop/t9",
  status: "idle",
  value: helper([shell("first-source"), shell("second-source")]),
  final: false,
  wake: false,
  ...extra,
});

describe("stop notice", () => {
  it("does not ask the parent to restart a child Herdr will recover", () => {
    const notice = frame({ status: "interrupted by shutdown", wake: true });
    expect(stopHead(notice)).toContain(notice.source);
    expect(stopHint(notice)).not.toBe(stopHint(frame({ wake: true })));
  });
  it("heads a stop with the wake-source count and the helper's address, not its pending list", () => {
    const head = stopHead(frame());
    expect(head).not.toContain("\n");
    expect(head).toMatch(/\b2 wake sources\b/u);
    expect(head).toContain("herdr:laptop/t9");
    expect(head).toContain("idle");
    expect(head).not.toContain("first-source");
  });

  it("includes the working-document path in a stop and final exit notice", () => {
    const value = helper([shell("first-source")]);
    value.inspection.workingDocument = "/work/draft.md";
    expect(stopHint(frame({ value }))).toContain("Working document: /work/draft.md");
    expect(stopHint(frame({ value, status: "exited", final: true, wake: true }))).toContain(
      "Working document: /work/draft.md",
    );
  });

  it("gives each kind of stop its own next step", () => {
    const hints = [
      stopHint(frame()),
      stopHint(frame({ wake: true })),
      stopHint(frame({ status: "waiting" })),
      stopHint(frame({ status: "exited", final: true, closed: true, wake: true })),
      stopHint(frame({ status: "exited", final: true, wake: true })),
      stopHint(frame({ status: "asleep", failedWake: true, wake: true })),
    ];
    expect(new Set(hints).size).toBe(hints.length);
    for (const hint of hints) expect(hint).not.toContain("\n");
  });

  it("reminds in one line with the address, the idle time and the first wake source", () => {
    const value = helper([shell("first-source"), shell("second-source")]);
    const line = idleReminder("subagent", "herdr:laptop/t9", "idle", 12 * 60_000 + 5_000, value);
    expect(line).not.toContain("\n");
    expect(line).toContain("herdr:laptop/t9");
    expect(line).toMatch(/\b12m\b/u);
    expect(line).toMatch(/\b2 wake sources\b/u);
    expect(line).toContain("first-source");
    expect(line).not.toContain("reply-fixture");
  });

  it("reminds that nothing pending will wake a helper without wake sources", () => {
    const line = idleReminder("replica", "herdr:laptop/t9", "idle", 1_000, helper());
    expect(line).not.toContain("wake source");
    expect(line).toMatch(/\b1s\b/u);
  });
});
