import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { SshBackend } from "agent-ide-axi/backend/ssh";
import { stopSshMasters } from "agent-ide-axi/backend/ssh-master";
import { startSshFixture } from "#integration/support/ssh-fixture.ts";

test("reuses the file transport when SSH configuration is slow", async () => {
  const fixture = await startSshFixture();
  const starts = path.join(fixture.root, "starts");
  await appendFile(fixture.config, `Match exec "sleep 1; echo start >> ${starts}"\n`);
  const backend = new SshBackend({
    id: "fixture",
    host: "fixture",
    workspace: fixture.workspace,
    configFile: fixture.config,
  });
  try {
    expect((await backend.lstat(fixture.workspace)).kind).toBe("directory");
    const file = path.join(fixture.workspace, "small.bin");
    await writeFile(file, Buffer.from([0, 255, 1, 2]));
    const first = (await readFile(starts, "utf8")).trim().split("\n").length;
    expect((await backend.lstat(fixture.workspace)).kind).toBe("directory");
    expect((await backend.lstat(fixture.workspace)).kind).toBe("directory");
    expect((await backend.readRange(file, -3, 2)).bytes).toEqual(Buffer.from([255, 1]));
    expect((await backend.readRange(file, 0, 32 * 1024 * 1024)).bytes).toEqual(
      Buffer.from([0, 255, 1, 2]),
    );
    const after = (await readFile(starts, "utf8")).trim().split("\n").length;
    expect(after).toBe(first);
    const large = Buffer.alloc(65_537, 9);
    await writeFile(file, large);
    expect((await backend.readRange(file, 0, large.length)).bytes).toEqual(large);
    const afterStream = (await readFile(starts, "utf8")).trim().split("\n").length;
    expect(afterStream).toBeGreaterThan(after);
  } finally {
    stopSshMasters();
    await fixture.stop();
  }
}, 60_000);

test("queued mutations time out without running and an interrupted worker is replaced", async () => {
  const fixture = await startSshFixture();
  const backend = new SshBackend({
    id: "fixture",
    host: "fixture",
    workspace: fixture.workspace,
    configFile: fixture.config,
  });
  const program = `import fcntl, os, sys\nfd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint('locked', flush=True)\nsys.stdin.read()\n`;
  const locker = spawn("python3", ["-c", program, fixture.workspace]);
  const active = new AbortController();
  try {
    await backend.lstat(fixture.workspace);
    await once(locker.stdout, "data");
    const running = backend.write(
      path.join(fixture.workspace, "running"),
      Buffer.from("one"),
      null,
      {
        signal: active.signal,
      },
    );
    const runningResult = running.catch((error: unknown) => error);
    // Give the first operation time to reach the held directory lock.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const queued = backend.write(path.join(fixture.workspace, "queued"), Buffer.from("two"), null, {
      timeoutMs: 100,
    });
    await expect(queued).rejects.toMatchObject({ code: "TIMEOUT", effect: "not-applied" });
    active.abort();
    expect(await runningResult).toMatchObject({ code: "CANCELLED", effect: "unknown" });
    locker.stdin.end();
    await once(locker, "exit");
    await expect(backend.lstat(path.join(fixture.workspace, "running"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(backend.lstat(path.join(fixture.workspace, "queued"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await backend.lstat(fixture.workspace)).kind).toBe("directory");
  } finally {
    active.abort();
    locker.stdin.end();
    locker.kill();
    stopSshMasters();
    await fixture.stop();
  }
}, 60_000);
