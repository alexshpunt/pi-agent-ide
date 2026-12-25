import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sshArguments, wslInteropPython } from "#unity/remote.ts";

function fixture(run: (dir: string, env: NodeJS.ProcessEnv) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "unity-interop-"));
  try {
    const probe = path.join(dir, "powershell.exe");
    writeFileSync(
      probe,
      '#!/bin/sh\necho "$WSL_INTEROP" >> "$PROBE_LOG"\nif [ "$WSL_INTEROP" = "$WORKING_SOCKET" ]; then exit 0; fi\necho "probe failed for $WSL_INTEROP" >&2\nexit 1\n',
    );
    chmodSync(probe, 0o755);
    const env = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      PROBE_LOG: path.join(dir, "log"),
    };
    run(dir, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function select(env: NodeJS.ProcessEnv, candidates: string[], release = "microsoft-standard") {
  const script = `${wslInteropPython}\nimport types\nos.uname = lambda: types.SimpleNamespace(release=${JSON.stringify(release)})\nglob.glob = lambda pattern: ${JSON.stringify(candidates)}\nensure_wsl_interop()\nprint(os.environ.get('WSL_INTEROP', ''))\n`;
  return spawnSync("python3", ["-c", script], { env, encoding: "utf8" });
}

void test("a working inherited socket takes precedence", () =>
  fixture((dir, env) => {
    env.WSL_INTEROP = "/inherited";
    env.WORKING_SOCKET = "/inherited";
    const result = select(env, ["/run/WSL/other_interop"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "/inherited");
    assert.deepEqual(readFileSync(path.join(dir, "log"), "utf8").trim().split("\n"), [
      "/inherited",
    ]);
  }));

void test("a stale inherited socket falls back to a working discovered socket", () =>
  fixture((dir, env) => {
    env.WSL_INTEROP = "/stale";
    env.WORKING_SOCKET = "/run/WSL/2_interop";
    const result = select(env, ["/run/WSL/2_interop", "/run/WSL/1_interop", "/stale"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), env.WORKING_SOCKET);
    assert.deepEqual(readFileSync(path.join(dir, "log"), "utf8").trim().split("\n"), [
      "/stale",
      "/run/WSL/1_interop",
      "/run/WSL/2_interop",
    ]);
  }));

void test("missing inherited socket uses discovered sockets", () =>
  fixture((_dir, env) => {
    delete env.WSL_INTEROP;
    env.WORKING_SOCKET = "/run/WSL/7_interop";
    const result = select(env, [env.WORKING_SOCKET]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), env.WORKING_SOCKET);
  }));

void test("no candidate sockets reports an actionable failure", () =>
  fixture((_dir, env) => {
    delete env.WSL_INTEROP;
    const result = select(env, []);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr);
  }));

void test("failure retains each attempted socket and probe diagnostic", () =>
  fixture((_dir, env) => {
    env.WSL_INTEROP = "/stale";
    const result = select(env, ["/run/WSL/1_interop"]);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes("/stale"));
    assert.ok(result.stderr.includes("/run/WSL/1_interop"));
    assert.ok(result.stderr.includes("probe failed for /stale"));
  }));

void test("non-WSL hosts do not invoke Windows programs", () =>
  fixture((dir, env) => {
    env.WSL_INTEROP = "/stale";
    const result = select(env, ["/run/WSL/1_interop"], "linux");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "/stale");
    assert.throws(() => readFileSync(path.join(dir, "log")));
  }));

void test("remote bootstrap passes the selected socket to a Windows executable", () =>
  fixture((dir, env) => {
    env.WSL_INTEROP = "/stale";
    env.WORKING_SOCKET = "/run/WSL/live_interop";
    env.PYTHONPATH = dir;
    writeFileSync(
      path.join(dir, "sitecustomize.py"),
      `import glob, os, types\nos.uname = lambda: types.SimpleNamespace(release='microsoft-standard')\nglob.glob = lambda pattern: ['/run/WSL/live_interop']\n`,
    );
    const command = path.join(dir, "unity.exe");
    writeFileSync(command, '#!/bin/sh\nprintf "%s" "$WSL_INTEROP"\n');
    chmodSync(command, 0o755);
    const args = sshArguments({ id: "studio", host: "host", workspace: "/work" }, command, []);
    const bootstrap = args.at(-1);
    assert.ok(bootstrap);
    const output = execFileSync("sh", ["-c", bootstrap], { env, encoding: "utf8" });
    assert.equal(output, env.WORKING_SOCKET);
  }));

void test("remote bootstrap executes the requested command with unchanged arguments", () =>
  fixture((dir, env) => {
    const command = path.join(dir, "unity");
    writeFileSync(command, '#!/bin/sh\nprintf "%s" "$1"\n');
    chmodSync(command, 0o755);
    const args = sshArguments({ id: "studio", host: "host", workspace: "/work" }, command, [
      "hello; $world",
    ]);
    const bootstrap = args.at(-1);
    assert.ok(bootstrap);
    const output = execFileSync("sh", ["-c", bootstrap], { env, encoding: "utf8" });
    assert.equal(output, "hello; $world");
  }));
