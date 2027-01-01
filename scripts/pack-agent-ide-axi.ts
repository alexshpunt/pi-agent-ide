#!/usr/bin/env node

/**
 * Packs the program `agent-ide-axi` with everything that it needs on Linux x64, so a machine needs only Node.js.
 * Usage: pack-agent-ide-axi.ts <file.tgz>
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { findRepositoryRoot } from "#scripts/repository-root.ts";

const [file] = process.argv.slice(2);
if (file === undefined) throw new Error("Usage: pack-agent-ide-axi.ts <file.tgz>");

const PLATFORM = "linux-x64";
const root = findRepositoryRoot(import.meta.url);
const folder = mkdtempSync(path.join(os.tmpdir(), "agent-ide-axi-"));
const target = path.join(folder, "package");
const run = (command: string, args: readonly string[], cwd: string) =>
  execFileSync(command, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });

try {
  run(process.execPath, [...process.execArgv, "scripts/build-agent-ide-axi.ts", target], root);
  // The packages bring their binaries, so none of them needs an install script.
  const install = ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
  run("npm", [...install, "--os=linux", "--cpu=x64", "--libc=glibc"], target);
  const prebuilds = path.join(target, "node_modules/node-pty/prebuilds");
  for (const platform of readdirSync(prebuilds).filter((name) => name !== PLATFORM))
    rmSync(path.join(prebuilds, platform), { recursive: true });
  run(process.execPath, [path.join(target, "dist/main.js"), "check"], folder);
  run("tar", ["--create", "--gzip", "--file", path.resolve(file), "package"], folder);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
