import { describe, expect, test } from "vitest";

import { CodemodeCallLedger, fileEffects, formatFailures } from "./failures.ts";

describe("CodemodeCallLedger", () => {
  test("counts every call and lists only the failed ones", () => {
    const ledger = new CodemodeCallLedger();
    ledger.record("script", { id: "1", tool: "read", source: "a.txt" });
    ledger.record(
      "script",
      { id: "2", tool: "read", source: "missing.txt" },
      { reason: "fixture-read-failure" },
    );
    ledger.record("script", { id: "3", tool: "read", source: "c.txt" });

    const summary = ledger.take("script");
    expect(summary).toMatch(/\b1\b/u);
    expect(summary).toMatch(/\b3\b/u);
    expect(summary).toContain("missing.txt");
    expect(summary).toContain("fixture-read-failure");
    expect(summary).not.toContain("a.txt");
    expect(summary).not.toContain("c.txt");
    expect(ledger.take("script")).toBeUndefined();
  });

  test("has no block for a script whose calls all succeeded", () => {
    const ledger = new CodemodeCallLedger();
    ledger.record("script", { id: "1", tool: "search" });
    expect(ledger.take("script")).toBeUndefined();
  });
});

test("formatFailures names changed and unknown files of a failed edit", () => {
  const summary = formatFailures(300, [
    {
      tool: "edit",
      source: "a.txt, b.txt",
      reason: "fixture-copy-failure",
      changed: ["changed.txt"],
    },
    { tool: "write", reason: "fixture-connection-failure", unknown: ["unknown.txt"] },
  ]);
  expect(summary).toMatch(/\b2\b/u);
  expect(summary).toMatch(/\b300\b/u);
  for (const value of [
    "a.txt, b.txt",
    "changed.txt",
    "unknown.txt",
    "fixture-copy-failure",
    "fixture-connection-failure",
  ])
    expect(summary).toContain(value);
});

test("fileEffects reads applied and unknown files from an edit receipt", () => {
  const receipt = {
    status: "partial",
    data: {
      files: [
        { source: "/w/a.txt", effect: "applied" },
        { source: "/w/b.txt", effect: "not-applied" },
        { source: "/w/c.txt", effect: "unknown" },
      ],
    },
  };
  expect(fileEffects(receipt, (source) => source.replace("/w/", ""))).toEqual({
    changed: ["a.txt"],
    unknown: ["c.txt"],
  });
  expect(fileEffects({ status: "error", errors: [] })).toEqual({});
});
