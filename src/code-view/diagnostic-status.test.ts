import { expect, test } from "vitest";

import { diagnosticStatus } from "./diagnostic-view.ts";

test("a completed check keeps the note its source attached, such as a server restart", () => {
  const status = diagnosticStatus([
    {
      source: "rust-analyzer",
      status: "ready",
      diagnostics: [],
      reason: "rust-analyzer was restarted.",
    },
  ]);
  expect(status).toContain("rust-analyzer: rust-analyzer was restarted.");
  expect(status).toContain("no diagnostics found");
});

test("a completed check without a note reports only that it completed", () => {
  expect(diagnosticStatus([{ source: "tsc", status: "ready", diagnostics: [] }])).toBe(
    "Checks completed (tsc); no diagnostics found at this point.",
  );
});
