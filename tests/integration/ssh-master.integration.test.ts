import { execFile } from "node:child_process";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import { SshBackend } from "#src/backend/ssh.ts";
import { stopSshMasters } from "#src/backend/ssh-master.ts";
import { startSshFixture, type SshFixture } from "#integration/support/ssh-fixture.ts";

const run = promisify(execFile);
const directory = `/tmp/pi-ssh-${process.getuid?.() ?? 0}`;
const fixtures: SshFixture[] = [];
afterEach(async () => {
  stopSshMasters();
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.stop()));
});

async function backendFor(policy: { readonly multiplex?: boolean } = {}) {
  const fixture = await startSshFixture({}, {}, undefined, policy);
  fixtures.push(fixture);
  const backend = new SshBackend({
    id: "fixture",
    host: "fixture",
    workspace: fixture.workspace,
    configFile: fixture.config,
  });
  return { fixture, backend };
}

/** Sockets and logs of this process's masters. */
async function ownFiles(): Promise<string[]> {
  const names = await readdir(directory).catch(() => []);
  return names.filter((name) => name.startsWith(`${process.pid}-`)).sort();
}

/** Sockets of this process's masters. */
async function ownSockets(): Promise<string[]> {
  return (await ownFiles()).filter((name) => !name.endsWith(".log"));
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The PID OpenSSH reports for the master behind a socket. */
async function masterPid(config: string, socket: string): Promise<number> {
  const { stderr } = await run("ssh", [
    "-F",
    config,
    "-o",
    `ControlPath=${directory}/${socket}`,
    "-O",
    "check",
    "fixture",
  ]);
  const pid = Number(/pid=(\d+)/u.exec(stderr)?.[1]);
  if (!Number.isSafeInteger(pid)) throw new Error("Missing master PID");
  return pid;
}

test("sequential requests reuse one master, which stops with its process", async () => {
  const { fixture, backend } = await backendFor();
  for (let index = 0; index < 4; index++) await backend.lstat(fixture.workspace);
  const sockets = await ownSockets();
  expect(sockets).toHaveLength(1);
  const pid = await masterPid(fixture.config, sockets[0] ?? "");
  await Promise.all(Array.from({ length: 3 }, () => backend.lstat(fixture.workspace)));
  expect(await masterPid(fixture.config, sockets[0] ?? "")).toBe(pid);
  stopSshMasters();
  // `ssh -O exit` returns once the master accepted the request; it exits right after.
  await expect.poll(() => running(pid), { timeout: 5000 }).toBe(false);
  expect(await ownFiles()).toEqual([]);
}, 60_000);

test("a killed master is replaced and no request fails", async () => {
  const { fixture, backend } = await backendFor();
  await backend.lstat(fixture.workspace);
  const [first] = await ownSockets();
  process.kill(await masterPid(fixture.config, first ?? ""), "SIGKILL");
  // The stale socket stays behind a SIGKILL; requests must not hang on it.
  expect(await backend.lstat(fixture.workspace)).toMatchObject({ kind: "directory" });
  expect(await backend.lstat(fixture.workspace)).toMatchObject({ kind: "directory" });
  const sockets = await ownSockets();
  expect(sockets).toHaveLength(1);
  expect(sockets[0]).not.toBe(first);
}, 60_000);

test("a bounded read recovers when its reused master was killed", async () => {
  const { fixture, backend } = await backendFor();
  const file = path.join(fixture.workspace, "range.bin");
  await writeFile(file, Buffer.from([0, 255, 1, 2]));
  await backend.lstat(file);
  const [first = ""] = await ownSockets();
  process.kill(await masterPid(fixture.config, first), "SIGKILL");
  const result = await backend.readRange(file, 1, 32 * 1024 * 1024);
  expect(result).toMatchObject({ bytes: Buffer.from([255, 1, 2]), offset: 1, totalBytes: 4 });
  const sockets = await ownSockets();
  expect(sockets).toHaveLength(1);
  expect(sockets[0]).not.toBe(first);
}, 60_000);

test.each([
  {
    operation: "journal cleanup",
    run: (backend: SshBackend, workspace: string) => backend.releaseJournal(workspace),
    effect: "not-applied",
  },
  {
    operation: "arbitrary Git command",
    run: (backend: SshBackend, workspace: string) => backend.queryGit(workspace, ["--version"]),
    effect: "not-applied",
  },
  {
    operation: "directory creation",
    run: (backend: SshBackend, workspace: string) =>
      backend.ensureObjectDirectory(`${workspace}/new-directory`, 0o755, null),
    effect: "unknown",
  },
])(
  "a failed reused channel does not replay $operation",
  async ({ run, effect }) => {
    const { fixture, backend } = await backendFor();
    await backend.lstat(fixture.workspace);
    const [socket = ""] = await ownSockets();
    process.kill(await masterPid(fixture.config, socket), "SIGKILL");
    await expect(run(backend, fixture.workspace)).rejects.toMatchObject({
      code: expect.stringMatching(/^(TRANSPORT_FAILED|INPUT_CLOSED)$/u) as unknown,
      effect,
    });
  },
  60_000,
);

test("stopping removes the socket of a master that died unnoticed", async () => {
  const { fixture, backend } = await backendFor();
  await backend.lstat(fixture.workspace);
  const [socket = ""] = await ownSockets();
  const pid = await masterPid(fixture.config, socket);
  process.kill(pid, "SIGKILL");
  await expect.poll(() => running(pid), { timeout: 5000 }).toBe(false);
  stopSshMasters();
  expect(await ownFiles()).toEqual([]);
}, 60_000);

test("concurrent requests beyond one master's sessions open more masters", async () => {
  const { fixture, backend } = await backendFor();
  const channels: Awaited<ReturnType<typeof backend.startProcess>>[] = [];
  try {
    // Each live process holds an independent SSH session until explicitly stopped.
    for (let index = 0; index < 12; index++)
      channels.push(await backend.startProcess("sleep", ["60"], fixture.workspace));
    const count = (await ownSockets()).length;
    expect(count).toBeGreaterThan(1);
    expect(count).toBeLessThanOrEqual(4);
  } finally {
    await Promise.all(channels.map((channel) => channel.stop()));
  }
}, 60_000);

test("a user's own ControlPath is used instead of a Pi master", async () => {
  const { fixture, backend } = await backendFor({ multiplex: true });
  await backend.lstat(fixture.workspace);
  expect(await ownFiles()).toEqual([]);
}, 60_000);

test("a reloaded module starts its own masters without touching earlier ones", async () => {
  const { fixture, backend } = await backendFor();
  await backend.lstat(fixture.workspace);
  const [first = ""] = await ownSockets();
  const pid = await masterPid(fixture.config, first);
  // Pi loads extension modules anew on every reload.
  vi.resetModules();
  const reloaded = await import("#src/backend/ssh.ts");
  await new reloaded.SshBackend({
    id: "fixture",
    host: "fixture",
    workspace: fixture.workspace,
    configFile: fixture.config,
  }).lstat(fixture.workspace);
  expect(await ownSockets()).toHaveLength(2);
  expect(await masterPid(fixture.config, first)).toBe(pid);
  stopSshMasters();
  await expect.poll(() => running(pid), { timeout: 5000 }).toBe(false);
  expect(await ownFiles()).toEqual([]);
}, 60_000);
