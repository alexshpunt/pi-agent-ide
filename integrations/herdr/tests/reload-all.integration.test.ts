import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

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
