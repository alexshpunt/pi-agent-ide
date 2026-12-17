import { describe, expect, it } from "vitest";
import { parseTaskState } from "#agent-data/task-binding/summary-parser.ts";

describe("bound task State summary", () => {
  it("extracts an explicit current activity and the Steps checklist", () => {
    const state = `Current: Checking names with commas and quotes in the exported file.

Steps
[x] Add the export action
[x] Verify filters, sorting and pagination
[ ] Check an empty result set
[ ] Open a pull request`;

    expect(parseTaskState(state)).toEqual({
      activity: {
        kind: "current",
        text: "Checking names with commas and quotes in the exported file.",
      },
      steps: [
        { text: "Add the export action", done: true },
        { text: "Verify filters, sorting and pagination", done: true },
        { text: "Check an empty result set", done: false },
        { text: "Open a pull request", done: false },
      ],
    });
  });

  it("extracts an explicit question without inferring an activity from steps", () => {
    const state = `Waiting for: Should an empty export download a file with headers or show “No orders”?

Steps
[ ] Check an empty result set`;
    expect(parseTaskState(state)).toEqual({
      activity: {
        kind: "waiting",
        text: "Should an empty export download a file with headers or show “No orders”?",
      },
      steps: [{ text: "Check an empty result set", done: false }],
    });
  });

  it("does not infer an activity from legacy prose or an open step", () => {
    expect(
      parseTaskState("Old note\nCurrent: This is not the leading line\n\nSteps\n[ ] Review output"),
    ).toEqual({
      activity: null,
      steps: [{ text: "Review output", done: false }],
    });
    expect(parseTaskState("Legacy notes\n[ ] Unrelated checkbox")).toEqual({
      activity: null,
      steps: [],
    });
  });

  it("recognizes Markdown checklist items and stops at the end of the Steps list", () => {
    expect(
      parseTaskState(
        "Current: Building\n\n## Steps\n- [X] Done\n- [ ] Next\n\n## Notes\n- [ ] Not a step",
      ),
    ).toEqual({
      activity: { kind: "current", text: "Building" },
      steps: [
        { text: "Done", done: true },
        { text: "Next", done: false },
      ],
    });
  });

  it("does not treat an empty activity as meaningful", () => {
    expect(parseTaskState("Current: \n\nSteps\n[ ] Work")).toEqual({
      activity: null,
      steps: [{ text: "Work", done: false }],
    });
  });
});
