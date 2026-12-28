import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { runScripts } from "#integration/support/run-script.ts";
import { startIsolatedSshWebFixture } from "./support/ssh-isolated-web-fixture.ts";

test("ordinary web tools keep local URLs local and reach an SSH-only network endpoint", async () => {
  const fixture = await startIsolatedSshWebFixture();
  const base = path.resolve(".tmp/ssh-web-network-tools");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  const source = `web:ssh://fixture/${fixture.url}/static?value=42#section`;
  try {
    await expect(
      fetch(fixture.url + "/static", { signal: AbortSignal.timeout(2000) }),
    ).rejects.toBeInstanceOf(Error);
    const { outputs, failed } = await runScripts({
      testFile: import.meta.filename,
      cwd,
      targets: [fixture.target],
      scripts: [
        `text(await read(${JSON.stringify(`${fixture.url}/static`)}).then(() => "LOCAL WORKED", () => "local stopped"));
text(await read(${JSON.stringify(source)}));
text(await read(${JSON.stringify(`web:ssh://fixture/${fixture.url}/browser`)}));`,
      ],
    });
    expect(failed, outputs[0]).toEqual([false]);
    for (const seen of [
      "local stopped",
      "Isolated café HTTP",
      `${fixture.url}/detail`,
      "Native value 42",
      "Native value 43",
    ])
      expect(outputs[0]).toContain(seen);
    await expect(
      fetch(fixture.url + "/red", { signal: AbortSignal.timeout(2000) }),
    ).rejects.toBeInstanceOf(Error);
  } finally {
    try {
      await fixture.stop();
      for (const file of [
        fixture.root,
        `/proc/${fixture.supervisorPid}`,
        `/proc/${fixture.sshdPid}`,
      ])
        await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}, 120_000);
