import { execFile } from "node:child_process";
import {
  access,
  chmod,
  chown,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { remoteLocation } from "agent-ide-axi/backend/identity";
import { runScripts } from "#integration/support/run-script.ts";
import { startSshPidNamespaceFixture } from "#integration/support/ssh-pid-namespace-fixture.ts";

const execute = promisify(execFile);
test("identical absolute file paths stay target-owned across private mount namespaces", async () => {
  const base = path.resolve(".tmp/ssh-file-identity-tests");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  await mkdir("/tmp/.tmp", { recursive: true });
  const shared = await mkdtemp("/tmp/.tmp/pi-ide-file-identities-");
  await chmod(shared, 0o755);
  const common = path.join(shared, "same-path");
  await mkdir(common, { mode: 0o755 });
  const name = "note café #?%.txt";
  await writeFile(path.join(common, name), "CONTROLLER\n");
  const left = await startSshPidNamespaceFixture();
  let right: Awaited<ReturnType<typeof startSshPidNamespaceFixture>> | undefined;
  try {
    right = await startSshPidNamespaceFixture();
    const fixtures = [left, right];
    const ids = ["left", "right"] as const;
    for (const [index, fixture] of fixtures.entries()) {
      const mountNamespace = await readlink(`/proc/${fixture.controllerPid}/ns/mnt`);
      expect(mountNamespace).not.toBe(await readlink("/proc/self/ns/mnt"));
      await mkdir(path.join(fixture.workspace, "nested"));
      await writeFile(path.join(fixture.workspace, name), `${ids[index]} café\r\nlast`);
      const owner = await stat(fixture.workspace);
      await chown(path.join(fixture.workspace, name), owner.uid, owner.gid);
      await writeFile(
        path.join(fixture.workspace, "invalid.txt"),
        Buffer.from([0x61, 0x80, 0xff, 0x0a]),
      );
      await symlink(path.join(common, name), path.join(fixture.workspace, "nested/link.txt"));
      // Both bindings are private to the exact owned namespace; the controller entry stays intact.
      await execute("nsenter", [
        "--target",
        String(fixture.controllerPid),
        "--mount",
        "--",
        "mount",
        "--bind",
        fixture.workspace,
        common,
      ]);
    }
    await writeFile(path.join(cwd, "invalid.txt"), Buffer.from([0x61, 0x80, 0xff, 0x0a]));
    const sources = ids.map((id) => remoteLocation(id, path.join(common, name)).source);
    const linkSource = remoteLocation("left", path.join(common, "nested/link.txt")).source;
    const invalidSource = remoteLocation("left", path.join(common, "invalid.txt")).source;
    const { outputs, failed } = await runScripts({
      testFile: import.meta.filename,
      cwd,
      disabled: ["ide.lsp", "ide.formatter", "ide.lint"],
      targets: fixtures.map((fixture, index) => ({
        id: ids[index] ?? "",
        host: "fixture",
        workspace: path.join(common, "nested"),
        configFile: fixture.config,
      })),
      scripts: [
        `const sources = ${JSON.stringify(sources)};
for (const source of [...sources, ${JSON.stringify(linkSource)}]) text(JSON.stringify(await read(source)));
await edit(sources[0], text => text.replace("left café", "LEFT VERIFIED"));
text(JSON.stringify(await Promise.all(sources.map(source => read(source)))));
const [local, remote] = await Promise.all(["invalid.txt", ${JSON.stringify(invalidSource)}].map(file => read(file)));
text("same: " + ([...local].join() === "97,128,255,10" && [...remote].join() === "97,128,255,10"));`,
      ],
    });
    const output = outputs[0] ?? "";
    expect(failed, output).toEqual([false]);
    for (const seen of [
      '"left café\\nlast"',
      '"right café\\nlast"',
      '["LEFT VERIFIED\\nlast","right café\\nlast"]',
      "same: true",
    ])
      expect(output).toContain(seen);
    expect(await readFile(path.join(left.workspace, name), "utf8")).toBe("LEFT VERIFIED\r\nlast");
    expect(await readFile(path.join(right.workspace, name), "utf8")).toBe("right café\r\nlast");
    expect(await readFile(path.join(common, name), "utf8")).toBe("CONTROLLER\n");
  } finally {
    await left.stop();
    await right?.stop();
    await rm(cwd, { recursive: true, force: true });
    await rm(shared, { recursive: true, force: true });
  }
  for (const fixture of [left, right]) {
    await expect(access(fixture.root)).rejects.toMatchObject({ code: "ENOENT" });
    for (const pid of [fixture.serverPid, fixture.controllerPid, fixture.controllerSshdPid])
      await expect(access(`/proc/${pid}`)).rejects.toMatchObject({ code: "ENOENT" });
  }
}, 90000);
