import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { reloadRegistryRoot } from "#herdr/reload-registry.ts";

const run = promisify(execFile);
const root = path.dirname(import.meta.dirname);
const fixture = path.join(root, "tests/fixtures/reload-all-pi.ts");
const cli = path.join(root, "bin/pi-reload-all.mjs");
const pi = fileURLToPath(
  import.meta.resolve("@earendil-works/pi-coding-agent").replace(/index\.js$/, "cli.js"),
);

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for fixture");
}
async function lines(file: string): Promise<number> {
  try {
    return (await readFile(file, "utf8")).trim().split("\n").length;
  } catch {
    return 0;
  }
}

test("reloads idle Pi and defers busy Pi until complete, reporting unreachable agents", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ra-"));
  const children: ChildProcessWithoutNullStreams[] = [];
  const idleMarker = path.join(dir, "idle");
  const busyMarker = path.join(dir, "busy");
  const started = path.join(dir, "started");
  const gate = path.join(dir, "gate");
  const bin = path.join(dir, "bin");
  let busyOutput = "";
  let idleOutput = "";
  try {
    await mkdir(bin);
    const hc = path.join(bin, "hc");
    const list = JSON.stringify({
      terminals: ["idle", "busy", "failed", "old", "blocked", "unavailable"].map((id) => ({
        address: `test/${id}`,
        name: id,
        state: "live",
        agent: "pi",
      })),
    });
    await writeFile(hc, `#!/bin/sh\nprintf '%s' '${list}'\n`);
    await chmod(hc, 0o700);
    const common = {
      ...process.env,
      TMPDIR: dir,
      PATH: `${bin}:${process.env.PATH}`,
      BUSY_MARKER: started,
      RELEASE_GATE: gate,
      PI_CODING_AGENT_DIR: path.join(dir, "agent"),
    };
    const start = (id: string, marker: string) => {
      const child = spawn(
        process.execPath,
        [pi, "--mode", "rpc", "--no-extensions", "-e", fixture, "--model", "reload-fixture/model"],
        {
          cwd: dir,
          env: { ...common, HC_TERMINAL_ID: id, RELOAD_MARKER: marker, RELOAD_MODE: id },
          stdio: "pipe",
        },
      );
      children.push(child);
      child.stderr.on("data", (data) => {
        busyOutput += String(data);
      });
      return child;
    };
    const idle = start("idle", idleMarker);
    idle.stdout.on("data", (data) => {
      idleOutput += String(data);
    });
    const busy = start("busy", busyMarker);
    const blockedMarker = path.join(dir, "blocked");
    const unavailableMarker = path.join(dir, "unavailable");
    start("blocked", blockedMarker);
    start("unavailable", unavailableMarker);
    busy.stdout.on("data", (data) => {
      busyOutput += String(data);
    });
    await waitFor(async () =>
      (
        await Promise.all([idleMarker, busyMarker, blockedMarker, unavailableMarker].map(lines))
      ).every((n) => n === 1),
    );
    const failedName = `${process.pid}-1234567890abcdef`;
    await writeFile(
      path.join(dir, `pi-herdr-reload-${process.getuid?.()}`, `${failedName}.json`),
      JSON.stringify({ pid: process.pid, terminal: "failed", socket: `${failedName}.sock` }),
    );
    busy.stdin.write(JSON.stringify({ type: "prompt", message: "fixture" }) + "\n");
    await waitFor(async () => (await lines(started)) === 1);
    const result = await run(process.execPath, [cli], { env: common }).then(
      (value) => ({ ...value, code: 0 }),
      (error: Error & { stdout: string; stderr: string; code: number }) => ({
        stdout: error.stdout,
        stderr: error.stderr,
        code: error.code,
      }),
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/Reloaded: 1; pending: 1; failed: 3; not reachable: 1/);
    expect(result.stdout).toContain("test/failed");
    expect(result.stdout).toContain("test/old");
    expect(result.stdout).toContain("test/blocked");
    expect(result.stdout).toContain("fixture startup failure");
    expect(result.stdout).toContain("test/unavailable");
    expect(await lines(blockedMarker)).toBe(1);
    expect(await lines(unavailableMarker)).toBe(1);
    expect(await lines(idleMarker)).toBe(2);
    expect(await lines(busyMarker)).toBe(1);
    await writeFile(gate, "go");
    await waitFor(async () => (await lines(busyMarker)) === 2);
    expect(busyOutput).toContain("Complete busy output");
    expect(await lines(started)).toBe(1);
    idle.stdin.write(JSON.stringify({ type: "prompt", message: "/fixture-ask" }) + "\n");
    await waitFor(async () => idleOutput.includes('"extension_ui_request"'));
    const request = idleOutput
      .split("\n")
      .map((line) => {
        try {
          return JSON.parse(line) as { type?: string; id?: string };
        } catch {
          return {};
        }
      })
      .find((event) => event.type === "extension_ui_request");
    expect(request?.id).toBeTruthy();
    const second = await run(process.execPath, [cli], { env: common }).then(
      (value) => value.stdout,
      (error: Error & { stdout: string }) => error.stdout,
    );
    expect(second).toMatch(/Reloaded: 1; pending: 1; failed: 3; not reachable: 1/);
    expect(await lines(idleMarker)).toBe(2);
    idle.stdin.write(
      JSON.stringify({ type: "extension_ui_response", id: request?.id, value: "answer" }) + "\n",
    );
    await waitFor(async () => (await lines(idleMarker)) === 3);
    expect(idle.exitCode).toBeNull();
  } finally {
    for (const child of children) child.kill();
    await Promise.all(
      children.map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) resolve();
            else child.once("exit", () => resolve());
          }),
      ),
    );
    await rm(dir, { recursive: true, force: true });
  }
}, 40000);

test("registers an endpoint and reloads with a long TMPDIR", async () => {
  const base = await mkdtemp(path.join(tmpdir(), "ra-long-"));
  const dir = path.join(base, "t".repeat(80));
  const bin = path.join(dir, "bin");
  const marker = path.join(dir, "started");
  let output = "";
  let child: ChildProcessWithoutNullStreams | undefined;
  let registry: string | undefined;
  try {
    await mkdir(dir, { recursive: true });
    await mkdir(bin);
    const uid = process.getuid?.();
    const legacySocket = path.join(
      dir,
      `pi-herdr-reload-${uid}`,
      `${process.pid}-0123456789abcdef.sock`,
    );
    expect(Buffer.byteLength(legacySocket)).toBeGreaterThan(107);
    const list = JSON.stringify({
      terminals: [{ address: "test/long", name: "long", state: "live", agent: "pi" }],
    });
    await writeFile(path.join(bin, "hc"), `#!/bin/sh\nprintf '%s' '${list}'\n`);
    await chmod(path.join(bin, "hc"), 0o700);
    const env = {
      ...process.env,
      TMPDIR: dir,
      PATH: `${bin}:${process.env.PATH}`,
      PI_CODING_AGENT_DIR: path.join(dir, "agent"),
      HC_TERMINAL_ID: "long",
      RELOAD_MARKER: marker,
      RELOAD_MODE: "long",
    };
    const piProcess = spawn(
      process.execPath,
      [pi, "--mode", "rpc", "--no-extensions", "-e", fixture, "--model", "reload-fixture/model"],
      { cwd: dir, env, stdio: "pipe" },
    );
    child = piProcess;
    piProcess.stdout.on("data", (data) => {
      output += String(data);
    });
    piProcess.stderr.on("data", (data) => {
      output += String(data);
    });
    await waitFor(async () => (await lines(marker)) === 1);
    const previousTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = dir;
    registry = reloadRegistryRoot();
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
    expect(registry.startsWith("/tmp/")).toBe(true);
    expect(
      Buffer.byteLength(path.join(registry, `${process.pid}-0123456789abcdef.sock`)),
    ).toBeLessThanOrEqual(107);
    const result = await run(process.execPath, [cli], { env });
    expect(result.stdout).toMatch(/Reloaded: 1; pending: 0; failed: 0; not reachable: 0/);
    await waitFor(async () => (await lines(marker)) === 2);
    expect(output).not.toContain("Herdr reload endpoint failed");
    expect(output).not.toContain("EINVAL");
    piProcess.kill();
    await new Promise<void>((resolve) => {
      if (piProcess.exitCode !== null || piProcess.signalCode !== null) resolve();
      else piProcess.once("exit", () => resolve());
    });
    expect(await readdir(registry)).toEqual([]);
  } finally {
    if (child) {
      const process = child;
      process.kill();
      await new Promise<void>((resolve) => {
        if (process.exitCode !== null || process.signalCode !== null) resolve();
        else process.once("exit", () => resolve());
      });
    }
    if (registry) await rm(registry, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
  }
}, 30000);

test("restart waits for the busy turn and registered background work", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rs-pi-"));
  const bin = path.join(dir, "bin");
  const started = path.join(dir, "started");
  const gate = path.join(dir, "turn-gate");
  const workGate = path.join(dir, "work-gate");
  const restartMarker = path.join(dir, "restart");
  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    await mkdir(bin);
    await writeFile(
      path.join(bin, "hc"),
      `#!/bin/sh\nprintf '%s' '{"terminals":[{"address":"test/busy","state":"live","agent":"pi"}]}'\n`,
    );
    await chmod(path.join(bin, "hc"), 0o700);
    const env = {
      ...process.env,
      TMPDIR: dir,
      PATH: `${bin}:${process.env.PATH}`,
      PI_CODING_AGENT_DIR: path.join(dir, "agent"),
      HC_TERMINAL_ID: "busy",
      RELOAD_MARKER: path.join(dir, "ready"),
      BUSY_MARKER: started,
      RELEASE_GATE: gate,
      WORK_GATE: workGate,
      RESTART_MARKER: restartMarker,
    };
    child = spawn(
      process.execPath,
      [pi, "--mode", "rpc", "--no-extensions", "-e", fixture, "--model", "reload-fixture/model"],
      { cwd: dir, env, stdio: "pipe" },
    );
    await waitFor(async () => (await lines(env.RELOAD_MARKER)) === 1);
    child.stdin.write(JSON.stringify({ type: "prompt", message: "fixture" }) + "\n");
    await waitFor(async () => (await lines(started)) === 1);
    const output = await run(process.execPath, [path.join(root, "bin/pi-restart-all.mjs")], {
      env,
    });
    expect(output.stdout).toMatch(/pending: 1/);
    expect(await lines(restartMarker)).toBe(0);
    await writeFile(gate, "go");
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(await lines(restartMarker)).toBe(0);
    await run(process.execPath, [cli], { env });
    await waitFor(async () => (await lines(env.RELOAD_MARKER)) === 2);
    expect(await lines(restartMarker)).toBe(0);
    await writeFile(workGate, "go");
    await waitFor(async () => (await lines(restartMarker)) === 1);
  } finally {
    if (child) {
      const process = child;
      process.kill();
      await new Promise<void>((resolve) => {
        if (process.exitCode !== null || process.signalCode !== null) resolve();
        else process.once("exit", () => resolve());
      });
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
