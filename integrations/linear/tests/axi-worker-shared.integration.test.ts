import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { jsonRecord } from "./fixtures/check.ts";
import { linearPackageRoot as root } from "#linear-tests/fixtures/package-root.ts";

/**
 * Several Pi processes use the machine's one `linear-axi` worker. The Pis are small stand-in
 * processes that call the Pi extension's own worker client; the worker is the backend's real
 * `worker.ts`, started by whichever client needs it first. The endpoint directory is private
 * to this test, so a worker of the user's own Pis is never reached.
 */

const clientScript = path.join(root, "tests/fixtures/axi-worker-client.ts");
const backendWorker = path.join(root, "packages/linear-axi/src/worker.ts");

let base: string;
let runtimeDirectory: string;
let executable: string;
let script: string;
const servers: Server[] = [];
const children = new Set<ChildProcess>();

interface Outcome {
  readonly ok: boolean;
  readonly output?: { readonly stdout: string; readonly exitCode: number };
  readonly message?: string;
}

interface PiOptions {
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly abortAfterMs?: number;
}

/** Start one stand-in Pi; its outcome arrives as the process's one JSON line. */
function pi(options: PiOptions = {}) {
  const request = {
    executable,
    cwd: base,
    args: options.args ?? ["auth", "epoch", "--json"],
    env: { ...process.env, ...options.env },
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    abortAfterMs: options.abortAfterMs,
  };
  const child = spawn(process.execPath, [clientScript, JSON.stringify(request)], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, XDG_RUNTIME_DIR: runtimeDirectory },
  });
  children.add(child);
  let text = "";
  let errors = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (text += chunk));
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (errors += chunk));
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  return {
    child,
    exited,
    async outcome(): Promise<Outcome> {
      await exited;
      // A stand-in that crashed before it printed explains itself on stderr.
      assert(text.trim() !== "" || child.killed, `the stand-in Pi printed nothing: ${errors}`);
      const record = jsonRecord(text.trim().split("\n").at(-1) ?? "{}");
      const output = record.output;
      return {
        ok: record.ok === true,
        message: typeof record.message === "string" ? record.message : undefined,
        output:
          typeof output === "object" &&
          output !== null &&
          "stdout" in output &&
          "exitCode" in output
            ? { stdout: String(output.stdout), exitCode: Number(output.exitCode) }
            : undefined,
      };
    },
  };
}

/** The user-isolated environment of one Pi: its own credentials store and connection. */
async function profile(connectionId?: string): Promise<Record<string, string>> {
  const directory = await mkdtemp(path.join(base, "profile-"));
  const env: Record<string, string> = {
    PI_CODING_AGENT_DIR: directory,
    XDG_CONFIG_HOME: directory,
  };
  if (connectionId) env.LINEAR_AXI_CONNECTION_ID = connectionId;
  return env;
}

/** Worker processes of this test's endpoint directory, by command line. */
async function workers(): Promise<{ pid: number; endpoint: string }[]> {
  const found: { pid: number; endpoint: string }[] = [];
  for (const name of await readdir("/proc")) {
    if (!/^\d+$/u.test(name)) continue;
    const line = await readFile(`/proc/${name}/cmdline`, "utf8").catch(() => "");
    const parts = line.split("\0");
    const index = parts.indexOf("--listen");
    if (index < 0 || !parts[index + 1]?.startsWith(runtimeDirectory)) continue;
    found.push({ pid: Number(name), endpoint: parts[index + 1] ?? "" });
  }
  return found;
}

/** A Linear endpoint that takes requests and never answers; resolves when one is dropped. */
async function silentLinear() {
  let arrive!: () => void;
  let drop!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const dropped = new Promise<void>((resolve) => (drop = resolve));
  const server = createServer((request) => {
    request.on("close", drop);
    arrive();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  return {
    arrived,
    dropped,
    env: {
      LINEAR_AXI_MCP_URL: `http://127.0.0.1:${address.port}/mcp`,
      LINEAR_AXI_MCP_TOKEN: "test-token",
    },
  };
}

beforeAll(async () => {
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  base = await mkdtemp(path.join(root, ".tmp", "axi-worker-shared-"));
  // The socket path has a short limit: keep the private endpoint directory's path short.
  runtimeDirectory = await mkdtemp(path.join(tmpdir(), "axw-"));
  const dist = path.join(base, "dist");
  await mkdir(dist);
  executable = path.join(dist, "bin.js");
  script = path.join(dist, "worker.js");
  await writeFile(executable, "");
  await writeFile(script, `import ${JSON.stringify(backendWorker)};\n`);
});

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  for (const { pid } of await workers()) process.kill(pid, "SIGKILL");
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await rm(base, { recursive: true, force: true });
  await rm(runtimeDirectory, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux")("one worker for every Pi on the machine", () => {
  test("three Pis share one worker and each keeps its own environment", async () => {
    const [first, second, third] = await Promise.all([
      profile(),
      profile("11111111-1111-4111-8111-111111111111"),
      profile(),
    ]);
    const outcomes = await Promise.all(
      [pi({ env: first }), pi({ env: second }), pi({ env: third })].map((client) =>
        client.outcome(),
      ),
    );
    const states = outcomes.map((outcome) => {
      expect(outcome.ok).toBe(true);
      expect(outcome.output?.exitCode).toBe(0);
      return jsonRecord(outcome.output?.stdout ?? "").state;
    });
    // The second Pi names a connection that does not exist in its own profile.
    expect(states).toEqual(["legacy", "signed-out", "legacy"]);
    // A worker that lost the race to listen may still be exiting when the clients are answered.
    await expect.poll(workers).toHaveLength(1);
  });

  test("a cancelled, a timed-out, an over-limit and a killed Pi leave the others' commands intact", async () => {
    const mine = await silentLinear();
    const others = await silentLinear();
    const view = ["issues", "view", "ENG-1"];
    const killed = pi({ args: view, env: { ...(await profile()), ...mine.env } });
    await mine.arrived;
    const hung = { args: view, env: { ...(await profile()), ...others.env } };
    const cancelled = pi({ ...hung, abortAfterMs: 300 });
    const timedOut = pi({ ...hung, timeoutMs: 500 });
    const tooLarge = pi({ args: ["issues", "frobnicate"], env: await profile(), maxBytes: 10 });
    const healthy = pi({ env: await profile() });
    killed.child.kill("SIGKILL");

    expect((await cancelled.outcome()).message).toContain("stopped by user");
    expect((await timedOut.outcome()).message).toContain("LINEAR_AXI_TIMEOUT");
    expect((await tooLarge.outcome()).message).toContain("LINEAR_AXI_OUTPUT_TOO_LARGE");
    const answer = await healthy.outcome();
    expect(answer.ok).toBe(true);
    expect(jsonRecord(answer.output?.stdout ?? "").state).toBe("legacy");
    // The killed client's dropped connection cancelled its request in the worker.
    await mine.dropped;
    expect(await workers()).toHaveLength(1);
    // The worker still serves a Pi that arrives afterwards.
    expect((await pi({ env: await profile() }).outcome()).ok).toBe(true);
  });

  test("a rebuilt backend gets a worker of its own and the older one is not reused", async () => {
    const before = (await workers())[0];
    assert(before);
    const later = new Date(Date.now() + 5000);
    await utimes(script, later, later);
    expect((await pi({ env: await profile() }).outcome()).ok).toBe(true);
    const running = await workers();
    expect(running).toHaveLength(2);
    expect(new Set(running.map((worker) => worker.endpoint)).size).toBe(2);
    // The older worker keeps serving until its idle exit; it is only no longer chosen.
    expect(running.map((worker) => worker.pid)).toContain(before.pid);
  });
});
