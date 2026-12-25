import { spawnSync } from "node:child_process";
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
const helper = setup.slice(0, setup.indexOf("# The Azure mirror"));

test("Go and Ruby downloads recover from transient errors but fail after bounded attempts", () => {
  const commands = setup.split("\n").filter((line) => /\b(go install|gem install)\b/.test(line));
  expect(commands).toHaveLength(2);
  for (const command of commands) {
    for (const failures of [2, 10]) {
      const script = `${helper}
attempts=0
sleep() { :; }
sudo() { "$@"; }
env() { shift; "$@"; }
go() { ((attempts += 1)); (( attempts > ${failures} )); }
gem() { ((attempts += 1)); (( attempts > ${failures} )); }
trap 'echo "attempts=$attempts"' EXIT
${command}
`;
      const result = spawnSync("bash", ["-e", "-c", script], { encoding: "utf8" });
      expect(result.status, command).toBe(failures === 2 ? 0 : 1);
      expect(result.stdout, command).toContain(`attempts=${failures === 2 ? 3 : 4}`);
    }
  }
});

test("each direct download uses curl's bounded transient-error retry", () => {
  const downloads = setup.split("\n").filter((line) => line.trimStart().startsWith("curl "));
  expect(downloads.length).toBeGreaterThan(0);
  for (const download of downloads) {
    expect(download).toContain("--fail");
    expect(download).toContain("--retry 3");
    expect(download).toContain("--retry-connrefused");
  }
});
