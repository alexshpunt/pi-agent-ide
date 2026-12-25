/**
 * A real interactive Pi in a pseudo-terminal: what reaches the terminal while its TUI is up, after
 * `/reload`, and when it crashes. No model is used.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { spawn } from "node-pty";
import { afterEach, describe, expect, it, vi } from "vitest";

import { diagnosticLogPath } from "#src/api/diagnostic-log.ts";

const PI = path.join(
  path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
  "cli.js",
);
const EXTENSION = path.resolve("src/pi-agent-ide.ts");

/**
 * Writes one line of each kind when a TUI session starts, after wrapping `console.log` over the
 * guard as another extension would. `/crash` throws outside every handler. The warning comes from
 * a worker, because Pi's CLI silences `process.emitWarning` on its main thread.
 */
const PROBE = `
import { appendFileSync } from "node:fs";
import { Worker } from "node:worker_threads";

export default function probe(pi) {
  const previous = console.log;
  console.log = (...values) => previous(...values);
  let load = 0;
  pi.on("session_start", (event) => {
    setTimeout(() => {
      const tag = "leak-" + event.reason;
      console.log(tag + "-log");
      console.warn(tag + "-warn");
      console.error(new Error(tag + "-error"));
      process.stderr.write(tag + "-stderr\\n");
      const worker = new Worker(
        "const { workerData } = require('node:worker_threads'); console.log(workerData + '-worker'); console.error(workerData + '-worker-stderr'); process.emitWarning(workerData + '-emitted')",
        { eval: true, workerData: tag },
      );
      worker.on("exit", () => setTimeout(() => appendFileSync(process.env.PROBE_DONE, tag + "\\n"), 200));
    }, 500);
  });
  pi.registerCommand("crash", {
    handler: async () => void setTimeout(() => { throw new Error("crash-is-visible"); }, 100),
  });
}
`;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function startPi() {
  const root = mkdtempSync(path.join(tmpdir(), "console-guard-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const agentDirectory = path.join(root, "agent");
  const project = path.join(root, "project");
  const done = path.join(root, "done");
  mkdirSync(agentDirectory);
  mkdirSync(project);
  writeFileSync(path.join(root, "probe.ts"), PROBE);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:PI_|HERDR_|VITEST)/u.test(name)),
  );
  const terminal = spawn(
    process.execPath,
    [
      PI,
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
      "--approve",
      "-e",
      EXTENSION,
      "-e",
      path.join(root, "probe.ts"),
    ],
    {
      cwd: project,
      cols: 100,
      rows: 40,
      env: { ...env, PI_CODING_AGENT_DIR: agentDirectory, PI_OFFLINE: "1", PROBE_DONE: done },
    },
  );
  let output = "";
  let exited = false;
  terminal.onData((data) => {
    output += data;
  });
  terminal.onExit(() => {
    exited = true;
  });
  cleanups.push(() => {
    if (!exited) terminal.kill();
  });
  const until = (check: () => boolean) =>
    vi.waitFor(
      () => {
        if (!check()) throw new Error(`Pi did not get there:\n${output.slice(-4000)}`);
      },
      { timeout: 90_000, interval: 100 },
    );
  return {
    type: (text: string) => terminal.write(text),
    output: () => output,
    log: () => readFileSync(diagnosticLogPath({ PI_CODING_AGENT_DIR: agentDirectory }), "utf8"),
    emitted: (reason: string) =>
      until(() => existsSync(done) && readFileSync(done, "utf8").includes(`leak-${reason}\n`)),
    exit: () => until(() => exited),
  };
}

const KINDS = ["log", "warn", "error", "stderr", "emitted", "worker", "worker-stderr"];

describe("console output in an interactive Pi", () => {
  it("stays off the terminal, also after /reload, and goes to the log", async () => {
    const pi = startPi();
    await pi.emitted("startup");
    pi.type("/reload\r");
    await pi.emitted("reload");
    pi.type("\u0004");
    await pi.exit();

    expect(pi.output()).not.toContain("leak-");
    for (const reason of ["startup", "reload"]) {
      for (const kind of KINDS) {
        const lines = pi.log().split(`leak-${reason}-${kind}\n`).length - 1;
        // The error entry continues with its stack on the same line as its message.
        expect(
          kind === "error" ? pi.log().includes(`Error: leak-${reason}-error`) : lines === 1,
          `${reason} ${kind}`,
        ).toBe(true);
      }
    }
  }, 120_000);

  it("leaves Pi's crash message on the terminal", async () => {
    const pi = startPi();
    await pi.emitted("startup");
    pi.type("/crash\r");
    await pi.exit();

    expect(pi.output()).toContain("crash-is-visible");
  }, 120_000);
});
