import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { findRepositoryRoot } from "#scripts/repository-root.ts";

const action = parse(
  readFileSync(
    path.join(findRepositoryRoot(import.meta.url), ".github/actions/setup-linux-tests/action.yml"),
    "utf8",
  ),
) as { runs: { steps: { name: string; run?: string }[] } };
const setup = action.runs.steps.find((step) => step.name === "Setup runtime tools")?.run;
if (!setup) throw new Error("Missing runtime setup");

test("each direct download uses curl's bounded transient-error retry", () => {
  const downloads = setup.split("\n").filter((line) => line.trimStart().startsWith("curl "));
  expect(downloads.length).toBeGreaterThan(0);
  for (const download of downloads) {
    expect(download).toContain("--fail");
    expect(download).toContain("--retry 3");
    expect(download).toContain("--retry-connrefused");
  }
});
