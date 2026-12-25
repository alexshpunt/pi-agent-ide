/**
 * Each case runs in a child Node process: what reaches its stdout and stderr is what would reach
 * the terminal, and Vitest's own console capture stays out of the way. The child fakes a TUI on
 * the screen by setting the two terminal properties the guard reads.
 */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { DIAGNOSTIC_LOG_LIMIT, diagnosticLogPath } from "./diagnostic-log.ts";

const MODULE = pathToFileURL(path.join(import.meta.dirname, "diagnostic-log.ts")).href;
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function temporary(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "diagnostic-log-"));
  directories.push(directory);
  return directory;
}

/** Run `body` in a fresh process with `guard` imported and `screen(true)` showing the TUI. */
function run(body: string, agentDirectory = temporary()) {
  const script = path.join(temporary(), "case.mjs");
  writeFileSync(
    script,
    `import { Worker } from "node:worker_threads";
import * as guard from ${JSON.stringify(MODULE)};
Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
const screen = (value) => Object.defineProperty(process.stdin, "isRaw", { value, configurable: true });
const worker = (code, options) => new Promise((resolve) => {
  const started = new Worker(code, { eval: true, ...options });
  let owned = "";
  started.stdout.on("data", (chunk) => { if (options?.stdout) owned += chunk; });
  started.on("exit", () => setTimeout(() => resolve(owned), 100));
});
${body}`,
  );
  const child = spawnSync(process.execPath, ["--experimental-strip-types", script], {
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDirectory, NODE_OPTIONS: "" },
    timeout: 30_000,
  });
  const file = diagnosticLogPath({ PI_CODING_AGENT_DIR: agentDirectory });
  let log = "";
  try {
    log = readFileSync(file, "utf8");
  } catch {
    // Nothing was logged.
  }
  // Node's own notice about type stripping is not output of the case.
  const stderr = child.stderr.replace(/^.*ExperimentalWarning.*\n(.*--trace-warnings.*\n)?/gmu, "");
  return { status: child.status, stdout: child.stdout, stderr, log, file };
}

const occurrences = (text: string, part: string): number => text.split(part).length - 1;

describe("console guard", () => {
  it("keeps every kind of output off a terminal that shows the TUI, once each in the log", () => {
    const result = run(`
      guard.installConsoleGuard();
      screen(true);
      console.log("kind-log");
      console.info("kind-info");
      console.warn("kind-warn");
      console.error(new Error("kind-error"));
      console.debug("kind-debug");
      console.table([{ name: "kind-table" }]);
      console.trace("kind-trace");
      console.count("kind-count");
      console.group(); console.dir({ kind: "kind-dir" }); console.groupEnd();
      console.clear();
      let called = 0;
      process.stderr.write("kind-stderr\\n", () => called++);
      process.stderr.write(Buffer.from("kind-bytes\\n"), "utf8", () => called++);
      const accepted = process.stderr.write("6b696e642d6865780a", "hex");
      process.emitWarning("kind-emitted");
      await worker("console.log('kind-worker-log'); console.error('kind-worker-error')");
      const owned = await worker("console.log('kind-owned')", { stdout: true });
      screen(false);
      console.log(JSON.stringify({ called, accepted, owned }));
    `);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ called: 2, accepted: true, owned: "kind-owned\n" });
    for (const kind of [
      "log",
      "info",
      "warn",
      "debug",
      "table",
      "count",
      "dir",
      "stderr",
      "bytes",
      "hex",
      "emitted",
      "worker-log",
      "worker-error",
    ]) {
      expect(occurrences(result.log, `kind-${kind}`), kind).toBe(1);
    }
    expect(result.log).toContain("Error: kind-error\n    at ");
    expect(result.log).toContain("Trace: kind-trace");
    expect(result.log).not.toContain("kind-owned");
    expect(result.log).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z pid=\d+ kind-log$/mu);
  });

  it("leaves the output on the terminal while no TUI is on the screen", () => {
    const result = run(`
      guard.installConsoleGuard();
      screen(true);
      console.log("during-tui");
      screen(false);
      console.log("plain-log");
      console.error("plain-error");
      process.stderr.write("plain-stderr\\n");
      await worker("console.log('plain-worker')");
      guard.logDiagnostic("own-diagnostic", 1);
      screen(true);
      guard.logDiagnostic("own-hidden");
    `);
    expect(result.stdout).toBe("plain-log\nplain-worker\n");
    expect(result.stderr).toBe("plain-error\nplain-stderr\nown-diagnostic 1\n");
    expect(result.log).toContain("during-tui");
    expect(result.log).toContain("own-diagnostic 1");
    expect(result.log).toContain("own-hidden");
    expect(result.log).not.toContain("plain-");
  });

  it("does not open stdin for a diagnostic to a stream that is no terminal", () => {
    const result = run(`
      Object.defineProperty(process.stderr, "isTTY", { value: false, configurable: true });
      let opened = 0;
      const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
      Object.defineProperty(process, "stdin", {
        configurable: true,
        get: () => (opened++, stdin.get.call(process)),
      });
      guard.installConsoleGuard();
      console.error("plain-error");
      guard.logDiagnostic("own-diagnostic");
      process.stdout.write(String(opened));
    `);
    expect(result.stderr).toBe("plain-error\nown-diagnostic\n");
    expect(result.stdout).toBe("0");
  });

  it("survives a diagnostic written after the reader of stderr is gone", async () => {
    const script = path.join(temporary(), "closed.mjs");
    const agentDirectory = temporary();
    writeFileSync(
      script,
      `import * as guard from ${JSON.stringify(MODULE)};
process.stdin.once("data", () => {
  guard.logDiagnostic("to-a-closed-pipe");
  setTimeout(() => { process.stdout.write("alive"); process.exit(0); }, 200);
});
process.stdout.write("ready");`,
    );
    const child = spawn(process.execPath, ["--experimental-strip-types", script], {
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDirectory, NODE_OPTIONS: "" },
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    await once(child.stdout, "data");
    child.stderr.destroy();
    child.stdin.end("go");
    const [status] = (await once(child, "exit")) as [number];
    expect({ status, stdout }).toEqual({ status: 0, stdout: "readyalive" });
  }, 30_000);

  it("stays in the chain across reloads without growing it, also under another wrapper", () => {
    const result = run(`
      const original = console.log;
      guard.installConsoleGuard();
      const ours = console.log;
      let seen = 0;
      const foreign = (...values) => { seen++; ours(...values); };
      console.log = foreign;
      const stderrOurs = process.stderr.write;
      process.stderr.write = (...values) => stderrOurs(...values);
      const stderrForeign = process.stderr.write;
      for (const version of [2, 3, 4]) {
        const reloaded = await import(${JSON.stringify(MODULE)} + "?load=" + version);
        reloaded.installConsoleGuard();
      }
      const kept = console.log === foreign && process.stderr.write === stderrForeign;
      screen(true);
      // Each reload looked for our wrapper through the foreign one with an empty call.
      seen = 0;
      console.log("wrapped-once");
      process.stderr.write("stderr-once\\n");
      // Another extension puts the function it saved back: our wrapper is gone from the chain.
      console.log = original;
      guard.installConsoleGuard();
      console.log("after-restore");
      screen(false);
      process.stdout.write(JSON.stringify({ kept, seen, workers: process.listenerCount("worker") }));
    `);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    // Nothing but the report: the restored original was not probed.
    expect(result.stdout).toBe(JSON.stringify({ kept: true, seen: 1, workers: 1 }));
    expect(occurrences(result.log, "wrapped-once")).toBe(1);
    expect(occurrences(result.log, "stderr-once")).toBe(1);
    expect(occurrences(result.log, "after-restore")).toBe(1);
  });

  it("rotates the log at its size limit and keeps one previous copy", () => {
    const result = run(`
      guard.installConsoleGuard();
      screen(true);
      for (let index = 0; index < 40; index++) console.log("x".repeat(60_000), index);
    `);
    expect(statSync(result.file).size).toBeLessThanOrEqual(DIAGNOSTIC_LOG_LIMIT);
    expect(statSync(`${result.file}.1`).size).toBeLessThanOrEqual(DIAGNOSTIC_LOG_LIMIT);
    expect(result.log).toContain(" 39\n");
  });

  it("drops output it cannot store, without printing or throwing", () => {
    const blocked = path.join(temporary(), "not-a-folder");
    writeFileSync(blocked, "");
    const result = run(
      `
      guard.installConsoleGuard();
      screen(true);
      console.error("lost");
      process.stderr.write("lost\\n");
      guard.logDiagnostic("lost", { get broken() { throw new Error("no"); } });
      process.stdout.write("alive");
    `,
      blocked,
    );
    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
      status: 0,
      stdout: "alive",
      stderr: "",
    });
  });
});
