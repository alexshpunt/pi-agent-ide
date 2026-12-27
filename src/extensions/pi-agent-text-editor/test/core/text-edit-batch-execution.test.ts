import { describe, expect, it } from "vitest";

import { BatchExecutionJournal } from "#src/core/text-edit-batch-execution.ts";

const result = { content: [{ type: "text" as const, text: "ok" }], details: {} };

describe("BatchExecutionJournal", () => {
  it("records completion and preserves the result", () => {
    const journal = new BatchExecutionJournal(["first", "second"]);
    const reporter = journal.reporter();

    reporter.start("first");
    reporter.complete("first", result);

    expect(journal.snapshot()).toEqual([
      { callId: "first", state: "completed", result },
      { callId: "second", state: "pending" },
    ]);
  });

  it("marks a running call unknown after an unclassified exception", () => {
    const journal = new BatchExecutionJournal(["call"]);
    const error = new Error("write boundary failed");

    journal.reporter().start("call");
    journal.markRunningUnknown(error);

    expect(journal.get("call")).toMatchObject({
      state: "failed-unknown",
      failure: { error, effect: "unknown" },
    });
  });
});
