import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { planChecks, runChecks } from "./pre-push-checks.ts";

const root = mkdtempSync(path.join(os.tmpdir(), "pre-push-checks-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function file(name: string, contents = "") {
  const target = path.join(root, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function manifest(
  directory: string,
  value: { name: string; dependencies?: Record<string, string>; scripts?: Record<string, string> },
) {
  file(path.join(directory, "package.json"), JSON.stringify(value));
}

manifest(".", { name: "root", dependencies: { leaf: "workspace:*" } });
manifest("packages/leaf", { name: "leaf" });
manifest("integrations/linear", {
  name: "linear",
  dependencies: { leaf: "workspace:*" },
  scripts: { typecheck: "tsc" },
});
file("packages/leaf/src/file.ts");
manifest("integrations/data", {
  name: "data",
  dependencies: { root: "workspace:*", linear: "workspace:*" },
  scripts: { typecheck: "tsc" },
});
manifest("integrations/other", {
  name: "other",
  dependencies: { root: "workspace:*" },
  scripts: { typecheck: "tsc" },
});
file("integrations/linear/src/file.ts");
file("src/file.ts");
file("scripts/file.ts");
file("README.md");

function checks(paths: string[]) {
  return planChecks(paths, root).map(({ args }) => args);
}

test("an empty change list does not inspect the repository or run checks", () => {
  assert.deepEqual(planChecks([], path.join(root, "missing")), []);
  assert.doesNotThrow(() => runChecks([]));
});

test("a failing check is propagated to the caller", () => {
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "pnpm"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
  const oldCwd = process.cwd();
  const oldPath = process.env.PATH;
  try {
    process.chdir(root);
    process.env.PATH = bin;
    assert.throws(() => runChecks(["scripts/file.ts"]));
  } finally {
    process.chdir(oldCwd);
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
  }
});

test("whole-tree lint blocks changed diagnostics but not unrelated diagnostics", () => {
  const bin = path.join(root, "lint-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    path.join(bin, "pnpm"),
    '#!/bin/sh\nif [ "$1" = exec ]; then printf "%s" "$LINT_OUTPUT"; exit "$LINT_STATUS"; fi\nexit 0\n',
    { mode: 0o755 },
  );
  const oldCwd = process.cwd();
  const saved = { ...process.env };
  try {
    process.chdir(root);
    process.env.PATH = bin;
    process.env.LINT_STATUS = "1";
    const diagnostic = (filename: string) => ({
      filename,
      message: "fixture diagnostic",
      code: "fixture",
      severity: "warning",
      labels: [],
    });
    process.env.LINT_OUTPUT = JSON.stringify({ diagnostics: [diagnostic("src/file.ts")] });
    assert.doesNotThrow(() => runChecks(["integrations/linear/src/file.ts"]));
    process.env.LINT_OUTPUT = JSON.stringify({
      diagnostics: [diagnostic("integrations/linear/src/file.ts")],
    });
    assert.throws(() => runChecks(["integrations/linear/src/file.ts"]));
    process.env.LINT_OUTPUT = "not json";
    assert.throws(() => runChecks(["integrations/linear/src/file.ts"]));
    process.env.LINT_OUTPUT = JSON.stringify({ diagnostics: [] });
    assert.throws(() => runChecks(["integrations/linear/src/file.ts"]));
    process.env.LINT_OUTPUT = JSON.stringify({ diagnostics: [{ message: "fixture failure" }] });
    assert.throws(() => runChecks(["integrations/linear/src/file.ts"]));
  } finally {
    process.chdir(oldCwd);
    process.env = saved;
  }
});

test("checks changed source and its dependent integration packages", () => {
  const commands = checks(["integrations/linear/src/file.ts"]);
  assert.deepEqual(commands, [
    ["exec", "oxlint", "--threads=4", "--deny-warnings", "--format=json", "."],
    ["--filter", "./integrations/data", "run", "typecheck"],
    ["--filter", "./integrations/linear", "run", "typecheck"],
  ]);
});

test("checks the root package and downstream integrations for public code", () => {
  const commands = checks(["src/file.ts"]);
  assert.deepEqual(commands, [
    ["exec", "oxlint", "--threads=4", "--deny-warnings", "--format=json", "."],
    [
      "exec",
      "oxlint",
      "--threads=4",
      "-A",
      "all",
      "--type-aware",
      "--type-check",
      "src",
      "packages",
      "scripts",
      "benchmarks",
      "tests",
    ],
    ["--filter", "./integrations/data", "run", "typecheck"],
    ["--filter", "./integrations/other", "run", "typecheck"],
  ]);
});

test("workspace package changes include directly and transitively dependent integrations", () => {
  const commands = checks(["packages/leaf/src/file.ts"]);
  assert.deepEqual(
    commands.slice(2).map((args) => args[1]),
    ["./integrations/data", "./integrations/linear", "./integrations/other"],
  );
});

test("checks root-only changes without checking unrelated integrations", () => {
  const commands = checks(["scripts/file.ts"]);
  assert.equal(commands.length, 2);
  assert.equal(commands[1]?.[1], "oxlint");
});

test("checks deleted source at package scope but does not pass its missing path to lint", () => {
  const commands = checks(["integrations/linear/src/deleted.ts"]);
  assert.deepEqual(commands, [
    ["--filter", "./integrations/data", "run", "typecheck"],
    ["--filter", "./integrations/linear", "run", "typecheck"],
  ]);
});

test("documentation changes alone do not run checks", () => {
  assert.deepEqual(checks(["README.md"]), []);
});

test("configuration and lockfile changes affect all checked packages", () => {
  const commands = checks(["pnpm-lock.yaml"]);
  assert.equal(commands.length, 4);
  assert.equal(commands[0]?.[1], "oxlint");
  assert.deepEqual(
    commands.slice(1).map((args) => args[1]),
    ["./integrations/data", "./integrations/linear", "./integrations/other"],
  );
});

test("checks that each test file has a runner when tests or their runners change", () => {
  for (const changed of ["src/deleted.test.ts", "vitest.integration.config.mjs"]) {
    assert.deepEqual(checks([changed])[0], ["run", "check:test-runners"], changed);
  }
});
