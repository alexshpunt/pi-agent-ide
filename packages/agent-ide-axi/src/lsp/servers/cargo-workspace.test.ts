import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";

import { cargoWorkspaceRoot } from "./cargo-workspace.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "cargo-workspace-"));
  directories.push(root);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

const PACKAGE = '[package]\nname = "x"\nversion = "0.1.0"\n';

test("a member crate of a workspace with a root package resolves to the workspace root", async () => {
  const root = await project({
    "Cargo.toml": `${PACKAGE}\n[workspace]\nmembers = ["crates/shell", "crates/sys"]\n`,
    "crates/shell/Cargo.toml": PACKAGE,
    "crates/sys/Cargo.toml": PACKAGE,
  });
  expect(await cargoWorkspaceRoot(path.join(root, "crates/shell"))).toBe(root);
  expect(await cargoWorkspaceRoot(path.join(root, "crates/sys"))).toBe(root);
  expect(await cargoWorkspaceRoot(root)).toBe(root);
});

test("member globs and multi-line member lists are understood", async () => {
  const root = await project({
    "Cargo.toml":
      '[workspace]\nmembers = [\n  "crates/*", # all crates\n  "tools/**",\n]\nexclude = ["crates/old"]\n',
    "crates/a/Cargo.toml": PACKAGE,
    "crates/old/Cargo.toml": PACKAGE,
    "tools/deep/er/Cargo.toml": PACKAGE,
  });
  expect(await cargoWorkspaceRoot(path.join(root, "crates/a"))).toBe(root);
  expect(await cargoWorkspaceRoot(path.join(root, "tools/deep/er"))).toBe(root);
  // The workspace excludes this package, so rust-analyzer must load it on its own.
  expect(await cargoWorkspaceRoot(path.join(root, "crates/old"))).toBe(
    path.join(root, "crates/old"),
  );
});

test("a package that no enclosing workspace lists stays its own root", async () => {
  const root = await project({
    "Cargo.toml": '[workspace]\nmembers = ["crates/a"]\n',
    "crates/a/Cargo.toml": PACKAGE,
    "other/Cargo.toml": PACKAGE,
  });
  expect(await cargoWorkspaceRoot(path.join(root, "other"))).toBe(path.join(root, "other"));
});

test("two independent packages are two roots", async () => {
  const root = await project({ "a/Cargo.toml": PACKAGE, "b/Cargo.toml": PACKAGE });
  expect(await cargoWorkspaceRoot(path.join(root, "a"))).toBe(path.join(root, "a"));
  expect(await cargoWorkspaceRoot(path.join(root, "b"))).toBe(path.join(root, "b"));
});

test("a directory without a Cargo.toml is left alone", async () => {
  const root = await project({
    "Cargo.toml": '[workspace]\nmembers = ["a"]\n',
    "a/src/lib.rs": "",
  });
  expect(await cargoWorkspaceRoot(path.join(root, "a/src"))).toBe(path.join(root, "a/src"));
});
