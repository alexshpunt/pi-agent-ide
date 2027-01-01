import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { initTheme, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { MutationPanel } from "#src/extensions/pi-agent-text-editor/renderer/mutation-panel.ts";
import type { SavedChange } from "pi-agent-text-editor/api/mutation-result";
import { compactMutationDetails } from "#src/extensions/pi-agent-text-editor/renderer/persisted-result.ts";
import { mutationResources } from "#src/extensions/pi-agent-text-editor/renderer/mutation-result.ts";

// The diff gives up after a wall-clock budget, so a loaded machine can build the live and the
// restored model with different outcomes. These tests compare the two, not the budget: freeze
// the clocks the diff reads so both models are always computed to completion.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
});

afterEach(() => {
  vi.useRealTimers();
});

function change(lines: number): SavedChange {
  const before = Array.from(
    { length: lines },
    (_, index) => `unchanged document line ${index}`,
  ).join("\n");
  return {
    path: "large.txt",
    created: false,
    before,
    after: before.replace("line 5\n", "line five\n"),
    changes: [],
    formatting: { status: "not-reported" },
    diffStatuses: [],
  };
}

const result = (lines: number) => ({ results: [change(lines)] });

test("stores the same diff model without whole-file snapshots or size-dependent untouched text", () => {
  const rich = result(10000);
  const compact = compactMutationDetails(rich);
  const serialized = JSON.stringify(compact);
  const restored = JSON.parse(serialized) as ReturnType<typeof compactMutationDetails>;
  expect(mutationResources(restored).map(({ model }) => model)).toEqual(
    mutationResources(rich).map(({ model }) => model),
  );
  expect(serialized).not.toMatch(/"(?:before|after|changes)":/);
  expect(serialized).not.toContain("unchanged document line 9999");
  expect(serialized.length).toBeLessThan(2000);
  expect(serialized.length).toBe(JSON.stringify(compactMutationDetails(result(100))).length);
});

test("bounds the final display across resources and marks a shortened window", () => {
  const crowded = {
    results: Array.from({ length: 500 }, (_, index) => ({
      ...change(100),
      path: `file-${index}.txt`,
    })),
  };
  const compact = compactMutationDetails(crowded);
  expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(33 * 1024);
  expect(compact.mutationDetailsTruncated).toBe(true);
  expect(compact.mutationRender[0]?.model.rows.some((row) => row.changed)).toBe(true);
  expect(compact.mutationRender.some(({ path }) => path === "file-499.txt")).toBe(false);
});

test("keeps the statuses of a saved diff", () => {
  const diffStatuses = [{ text: "Fixture status", tone: "success" }] as const;
  const restored = JSON.parse(
    JSON.stringify(compactMutationDetails({ results: [{ ...change(100), diffStatuses }] })),
  ) as ReturnType<typeof compactMutationDetails>;
  expect(restored.mutationRender[0]?.diffStatuses).toEqual(diffStatuses);
});

test("keeps restored panels identical through width and expansion changes", () => {
  initTheme("dark", false);
  const theme = Object.assign(Object.create(null) as Theme, {
    fg: (_color: ThemeColor, text: string) => `\u001b[38;2;180;180;180m${text}\u001b[39m`,
    bg: (_color: string, text: string) => `\u001b[48;2;32;37;43m${text}\u001b[49m`,
    bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
    getFgAnsi: () => "\u001b[38;2;180;180;180m",
    getBgAnsi: () => "\u001b[48;2;32;37;43m",
    getColorMode: () => "truecolor" as const,
  });
  const rich = result(100);
  const restored = JSON.parse(JSON.stringify(compactMutationDetails(rich))) as ReturnType<
    typeof compactMutationDetails
  >;
  const before = new MutationPanel(theme);
  const after = new MutationPanel(theme);
  before.setResultResources(mutationResources(rich));
  after.setResultResources(mutationResources(restored));
  for (const expanded of [false, true, false]) {
    before.setExpanded(expanded);
    after.setExpanded(expanded);
    for (const width of [160, 40, 80, 160]) {
      expect(after.render(width)).toEqual(before.render(width));
    }
  }
});
