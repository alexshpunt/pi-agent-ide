import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDiffModel } from "#src/extensions/pi-agent-text-editor/renderer/diff-model.ts";
import writeAlignment from "./fixtures/write-alignment.json" with { type: "json" };
import replaceFormatted from "./fixtures/replace-formatted.json" with { type: "json" };

function modified(before: string, after: string) {
  const model = createDiffModel(before, after);
  expect(model).toMatchObject({ added: 0, modified: 1, removed: 0 });
  expect(model.rows).toHaveLength(1);
  return model.rows[0];
}

// Content checks use a fixed clock; expired deadlines are checked separately.
beforeEach(() => vi.useFakeTimers({ toFake: ["Date", "performance"] }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("precise inline changes", () => {
  test("keeps a full replacement block available within the alignment budget", () => {
    const before = Array.from({ length: 60 }, (_, index) => `const filler${index} = ${index};`);
    const replacements = Array.from(
      { length: 18 },
      (_, index) =>
        `const swappedLine${String(index + 1).padStart(2, "0")} = "diff-view-row-${String(index + 1).padStart(2, "0")}";`,
    );
    const after = [...before];
    after.splice(9, replacements.length, ...replacements);
    const model = createDiffModel(`${before.join("\n")}\n`, `${after.join("\n")}\n`, [], {
      project: false,
    });
    expect(model.omittedChanges?.unavailable).not.toBe(true);
    for (const text of replacements) {
      expect(model.rows.some((row) => row.text === text)).toBe(true);
    }
  });
  test.each([
    ["timeout: 1_000,", "timeout: 5_000,", [{ from: 9, to: 10 }]],
    ["const userId = 1;", "const userID = 1;", [{ from: 11, to: 12 }]],
    [
      "a1 middle b2",
      "a3 middle b4",
      [
        { from: 1, to: 2 },
        { from: 11, to: 12 },
      ],
    ],
    ["\t👩‍💻 café1", "\t👩‍💻 café2", [{ from: 11, to: 12 }]],
  ])("highlights only changed characters in %s", (before, after, ranges) => {
    expect(modified(before, after)).toMatchObject({ addedRanges: ranges, deletedOffsets: [] });
  });

  test.each([
    ["return await run();", "return run();", [7]],
    ["await run();", "run();", [0]],
    ["run(); // old", "run();", [6]],
    ["a!b?c", "abc", [1, 2]],
    ["  run();  ", "    run();", []],
  ])("marks pure deletions without old text in %s", (before, after, offsets) => {
    const model = createDiffModel(before, after);
    if (offsets.length === 0) {
      expect(model.rows).toEqual([]);
    } else {
      expect(modified(before, after)).toMatchObject({
        text: after,
        addedRanges: [],
        deletedOffsets: offsets,
      });
    }
  });

  test("ignores edge whitespace even when the line has another change", () => {
    expect(modified("  value1();  ", "    value2();")).toMatchObject({
      addedRanges: [{ from: 9, to: 10 }],
      deletedOffsets: [],
    });
  });

  test("keeps partial edits paired next to a real insertion and repeated lines", () => {
    const model = createDiffModel(
      "start\ncall(1);\ncall(1);\nend",
      "start\ncall(2);\ntrace();\ncall(1);\nend",
    );
    expect(model).toMatchObject({ added: 1, modified: 1, removed: 0 });
    expect(model.rows.filter((row) => row.changed)).toMatchObject([
      {
        kind: "modified",
        text: "call(2);",
        beforeLine: 2,
        afterLine: 2,
        addedRanges: [{ from: 5, to: 6 }],
      },
      { kind: "added", text: "trace();", afterLine: 3 },
    ]);
  });

  test("keeps a line diff when a replacement exceeds the pairing limit", () => {
    const before = Array.from({ length: 200 }, () => "aaaa").join("\n");
    const after = Array.from({ length: 200 }, () => "zzzz").join("\n");
    const model = createDiffModel(before, after);
    expect(model.omittedChanges?.unavailable).not.toBe(true);
    expect(model).toMatchObject({ added: 200, modified: 0, removed: 200 });
    expect(model.rows).toHaveLength(400);
    expect(model.rows[0]).toMatchObject({
      kind: "removed",
      text: "aaaa",
      beforeLine: 1,
    });
    expect(model.rows[200]).toMatchObject({
      kind: "added",
      text: "zzzz",
      afterLine: 1,
    });
  });

  test("keeps disjoint replacement lines without spending the detailed comparison budget", () => {
    vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(101);
    const before = Array.from({ length: 200 }, () => "aaaa").join("\n");
    const after = Array.from({ length: 200 }, () => "zzzz").join("\n");
    const model = createDiffModel(before, after);
    expect(model.omittedChanges?.unavailable).not.toBe(true);
    expect(model).toMatchObject({ added: 200, modified: 0, removed: 200 });
    expect(model.rows).toHaveLength(400);
  });
  test("keeps the reported test-file write visible", () => {
    const model = createDiffModel(writeAlignment.before, writeAlignment.after);
    expect(model.omittedChanges?.unavailable).not.toBe(true);
    expect(model.rows.some((row) => row.changed && row.text.includes("computer_open"))).toBe(true);
    expect(model.added + model.modified + model.removed).toBeGreaterThan(0);
  });
  test("pairs the lines of a formatted declaration replacement", () => {
    // A ~90-line replace in a 721-line file, rewritten by the formatter afterwards.
    const model = createDiffModel(replaceFormatted.before, replaceFormatted.after, [], {
      project: false,
    });
    expect(model.omittedChanges?.unavailable).not.toBe(true);
    // Whole-file counts; the final panel shows 27 of the added rows inside the edit's window.
    expect(model).toMatchObject({ added: 33, modified: 8, removed: 13 });
    expect(
      model.rows.find(
        (row) =>
          row.kind === "modified" && row.text.includes("const { errorsOf, texts } = context;"),
      ),
    ).toBeDefined();
  });
  test("leaves changed blocks as removed and added rows without line pairing", () => {
    const model = createDiffModel(replaceFormatted.before, replaceFormatted.after, [], {
      project: false,
      pairLines: false,
    });
    // The 8 modified lines of the paired model each become one removed and one added row.
    expect(model).toMatchObject({ added: 41, modified: 0, removed: 21 });
  });
  test("diffs files of a few megabytes", () => {
    const lines = Array.from({ length: 60_000 }, (_, index) => `const value${index} = ${index};`);
    const before = lines.join("\n");
    expect(before.length).toBeGreaterThan(1_000_000);
    const model = createDiffModel(before, before.replace("value30000 = 30000", "value30000 = 1"));
    expect(model).toMatchObject({ added: 0, modified: 1, removed: 0 });
  });
  test("reports unavailable above the document size limit", () => {
    const before = "const value = 1;\n".repeat(120_000);
    const model = createDiffModel(before, `${before}const extra = 2;\n`);
    expect(model.omittedChanges?.unavailable).toBe(true);
  });
  test("reports unavailable when the comparison deadline expires", () => {
    vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(101);
    const model = createDiffModel("old();", "new();");
    expect(model.omittedChanges?.unavailable).toBe(true);
  });

  test("reports unavailable when the line comparison time budget expires", () => {
    vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(101);
    const before = [
      "shared();",
      ...Array.from({ length: 11_000 }, (_, index) => `old${index}();`),
    ].join("\n");
    const after = [
      "shared();",
      ...Array.from({ length: 11_000 }, (_, index) => `new${index}();`),
    ].join("\n");
    const model = createDiffModel(before, after);
    expect(model.omittedChanges?.unavailable).toBe(true);
  });
});
