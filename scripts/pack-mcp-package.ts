#!/usr/bin/env node

/**
 * Packs the program `agent-ide-axi` as the npm package `@alexshpunt/agent-ide`.
 * Usage: pack-mcp-package.ts <file.tgz>
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { findRepositoryRoot } from "#scripts/repository-root.ts";

const [file] = process.argv.slice(2);
if (file === undefined) throw new Error("Usage: pack-mcp-package.ts <file.tgz>");

const root = findRepositoryRoot(import.meta.url);
const folder = mkdtempSync(path.join(os.tmpdir(), "agent-ide-mcp-"));
const target = path.join(folder, "package");
const run = (command: string, args: readonly string[], cwd: string) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

try {
  run(process.execPath, [...process.execArgv, "scripts/build-agent-ide-axi.ts", target], root);
  // Claude Code installs the dependencies of a plugin only with a lockfile, and npm publishes only this one.
  run(
    "npm",
    ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
    target,
  );
  renameSync(path.join(target, "package-lock.json"), path.join(target, "npm-shrinkwrap.json"));
  const packed = run(
    "npm",
    ["pack", "--ignore-scripts", "--silent", "--pack-destination", folder],
    target,
  );
  copyFileSync(path.join(folder, packed.trim()), path.resolve(file));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
