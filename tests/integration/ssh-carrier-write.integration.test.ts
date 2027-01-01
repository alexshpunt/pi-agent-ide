import path from "node:path";
import { expect, test } from "vitest";
import { startSshCarrierFixture } from "#integration/support/ssh-carrier-fixture.ts";
import { SshBackend, SshBackendError } from "agent-ide-axi/backend/ssh";
import { SshBackendRegistry } from "agent-ide-axi/backend/registry";
import { readSshProcessMetadata } from "#integration/support/ssh-process-metadata.ts";

test.each([
  { phase: "before", directFileWorker: false },
  { phase: "after", directFileWorker: false },
  { phase: "before", directFileWorker: true },
  { phase: "after", directFileWorker: true },
])(
  "real SSH carrier loss $phase commit keeps the write unknown (direct worker: $directFileWorker)",
  async ({ phase, directFileWorker }) => {
    const fixture = await startSshCarrierFixture(
      { python3: path.resolve("tests/integration/fixtures/ssh-carrier-write-gate.py") },
      { CARRIER_WRITE_PHASE: phase },
    );
    const file = `${fixture.workspace}/carrier-owned.txt`;
    const marker = `${fixture.workspace}/carrier-write-ready`;
    const release = `${fixture.workspace}/carrier-write-release`;
    const project = `ssh://fixture${fixture.workspace}`;
    const registry = new SshBackendRegistry([fixture.direct.target]);
    let pending: Promise<unknown> | undefined;
    let pid: number | undefined;
    let workerPid: number | undefined;
    const expectGone = async (ownedPid: number) => {
      const gone = await fixture.direct.execute(
        "/usr/bin/python3",
        [
          "-c",
          "import pathlib,sys,time; p=pathlib.Path('/proc')/sys.argv[1]; end=time.monotonic()+3\nwhile p.exists() and time.monotonic()<end: time.sleep(.02)\nprint('alive' if p.exists() else 'gone')",
          String(ownedPid),
        ],
        fixture.workspace,
      );
      expect(gone.stdout.toString("utf8")).toBe("gone\n");
      await expect(readSshProcessMetadata(registry, project, ownedPid)).rejects.toMatchObject({
        code: "ENOENT",
      });
    };
    try {
      const original = Buffer.from("before café\n");
      const changed = Buffer.from("after café\n");
      const expected = await fixture.direct.write(file, original, null);
      const backend = new SshBackend(fixture.target, { directFileWorker });
      pending = backend.write(file, changed, expected).catch((error: unknown) => error);
      const observed = await fixture.direct.execute(
        "/usr/bin/python3",
        [
          "-c",
          "import pathlib,sys,time; p=pathlib.Path(sys.argv[1]); end=time.monotonic()+3\nwhile not p.exists() and time.monotonic()<end: time.sleep(.02)\nprint(p.read_text() if p.exists() else '{}')",
          marker,
        ],
        fixture.workspace,
      );
      const receipt: unknown = JSON.parse(observed.stdout.toString("utf8"));
      if (
        !receipt ||
        typeof receipt !== "object" ||
        !("pid" in receipt) ||
        typeof receipt.pid !== "number" ||
        !Number.isSafeInteger(receipt.pid) ||
        receipt.pid < 1 ||
        !("worker_pid" in receipt) ||
        typeof receipt.worker_pid !== "number" ||
        !Number.isSafeInteger(receipt.worker_pid) ||
        receipt.worker_pid < 1 ||
        receipt.worker_pid === receipt.pid ||
        !("phase" in receipt) ||
        receipt.phase !== phase
      )
        throw new Error("No exact owned native write gate");
      pid = receipt.pid;
      workerPid = receipt.worker_pid;
      expect((await readSshProcessMetadata(registry, project, pid))[0]?.pid).toBe(pid);
      expect((await readSshProcessMetadata(registry, project, workerPid))[0]?.pid).toBe(workerPid);
      // Independent evidence establishes which side of commit the real socket cut occurs on.
      expect((await fixture.direct.read(file)).bytes).toEqual(
        phase === "after" ? changed : original,
      );
      expect(await fixture.dropConnections()).toBe(1);
      const failure = await pending;
      // The persistent worker reports the lost reply with the mutation's unknown effect.
      expect(failure).toBeInstanceOf(SshBackendError);
      expect(failure).toMatchObject({
        code: "TRANSPORT_FAILED",
        effect: "unknown",
        source: `${project}/carrier-owned.txt`,
      });
      await expectGone(pid);
      await expectGone(workerPid);
      expect((await fixture.direct.read(file)).bytes).toEqual(
        phase === "after" ? changed : original,
      );
      const external = Buffer.from("external café edit\n");
      const current = await fixture.direct.read(file);
      await fixture.direct.write(file, external, current.version);
      await expect(
        backend.write(file, Buffer.from("blind retry\n"), expected),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        effect: "not-applied",
      });
      expect((await fixture.direct.read(file)).bytes).toEqual(external);
    } finally {
      try {
        // The owned flag releases only the test gate; no guessed numeric PID is signalled.
        await fixture.direct.write(release, Buffer.from("release\n"), null);
        await pending;
        if (pid !== undefined) await expectGone(pid);
        if (workerPid !== undefined) await expectGone(workerPid);
      } finally {
        await fixture.stop();
      }
    }
  },
  60000,
);
