import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { startSshFixture } from "#integration/support/ssh-fixture.ts";
import { SshBackendRegistry } from "agent-ide-axi/backend/registry";
import { createOwnedFormatterRuntime } from "agent-ide-axi/backend/formatter-registration";

test("a slow owner formatter reuses its file worker, then releases it when idle", async () => {
  const fixture = await startSshFixture();
  const base = path.resolve(".tmp/ssh-formatter-worker-lifetime");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "run-"));
  const originalPath = process.env.PATH;
  const calls = path.join(cwd, "direct-calls");
  const bin = path.join(cwd, "bin");
  const root = `ssh://fixture${fixture.workspace}`;
  const source = `${root}/note.fixture`;
  try {
    await mkdir(bin);
    await writeFile(
      path.join(bin, "ssh"),
      `#!/bin/sh\ncase " $* " in *" -T "*) case "$*" in *ControlPath=*) ;; *) printf 'call\\n' >> '${calls}' ;; esac ;; esac\nexec /usr/bin/ssh "$@"\n`,
    );
    await chmod(path.join(bin, "ssh"), 0o755);
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    await writeFile(path.join(fixture.workspace, "note.fixture"), "before\n");
    const registry = new SshBackendRegistry(
      [
        {
          id: "fixture",
          host: "fixture",
          workspace: fixture.workspace,
          configFile: fixture.config,
        },
      ],
      { directFileWorker: true },
    );
    const runtime = createOwnedFormatterRuntime(registry);
    const result = await runtime.run(
      {
        extensions: [".fixture"],
        run: { command: ["python3", "-c", "import time; time.sleep(11); print('AFTER')"] },
        output: "stdout",
      },
      root,
      source,
    );
    expect(result).toEqual({ ok: true, changed: true });
    expect(await readFile(path.join(fixture.workspace, "note.fixture"), "utf8")).toBe("AFTER\n");
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const owner = registry.resolve(source);
    if (!owner) throw new Error("Missing fixture owner");
    await owner.backend.read(`${fixture.workspace}/note.fixture`);
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(2);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await fixture.stop();
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);

test("cancellation releases only the hold while the formatter continues", async () => {
  const fixture = await startSshFixture();
  const base = path.resolve(".tmp/ssh-formatter-cancellation");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "run-"));
  const originalPath = process.env.PATH;
  const calls = path.join(cwd, "direct-calls");
  const bin = path.join(cwd, "bin");
  const root = `ssh://fixture${fixture.workspace}`;
  const source = `${root}/note.fixture`;
  const marker = path.join(fixture.workspace, "started");
  const releaseMarker = path.join(fixture.workspace, "release");
  const file = path.join(fixture.workspace, "note.fixture");
  try {
    await mkdir(bin);
    await writeFile(
      path.join(bin, "ssh"),
      `#!/bin/sh\ncase " $* " in *" -T "*) case "$*" in *ControlPath=*) ;; *) printf 'call\\n' >> '${calls}' ;; esac ;; esac\nexec /usr/bin/ssh "$@"\n`,
    );
    await chmod(path.join(bin, "ssh"), 0o755);
    process.env.PATH = `${bin}:${originalPath ?? ""}`;
    await writeFile(file, "before\n");
    const registry = new SshBackendRegistry(
      [
        {
          id: "fixture",
          host: "fixture",
          workspace: fixture.workspace,
          configFile: fixture.config,
        },
      ],
      { directFileWorker: true },
    );
    const runtime = createOwnedFormatterRuntime(registry);
    const controller = new AbortController();
    const running = runtime.run(
      {
        extensions: [".fixture"],
        run: {
          command: [
            "python3",
            "-c",
            "import pathlib,time; pathlib.Path('started').touch(); exec(\"while not pathlib.Path('release').exists(): time.sleep(.05)\"); print('AFTER')",
          ],
        },
        output: "stdout",
      },
      root,
      source,
      false,
      controller.signal,
    );
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        await readFile(marker);
        break;
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    const owner = registry.resolve(source);
    if (!owner) throw new Error("Missing fixture owner");
    expect((await owner.backend.read(file)).bytes.toString()).toBe("before\n");
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(2);
    await writeFile(releaseMarker, "");
    expect(await running).toEqual({ ok: true, changed: true });
    expect(await readFile(file, "utf8")).toBe("AFTER\n");
    await expect(
      runtime.run(
        { extensions: [".fixture"], run: { command: [] }, output: "stdout" },
        root,
        source,
      ),
    ).rejects.toBeInstanceOf(Error);
    await new Promise((resolve) => setTimeout(resolve, 11_000));
    await owner.backend.read(file);
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(3);
    expect(await readFile(file, "utf8")).toBe("AFTER\n");
  } finally {
    await writeFile(releaseMarker, "");
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await fixture.stop();
    await rm(cwd, { recursive: true, force: true });
  }
}, 45_000);
