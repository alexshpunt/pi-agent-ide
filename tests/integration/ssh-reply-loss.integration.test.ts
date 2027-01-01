import path from "node:path";
import { expect, test } from "vitest";
import { SshBackend } from "agent-ide-axi/backend/ssh";
import { startSshFixture } from "#integration/support/ssh-fixture.ts";

// The fixture forwards a real SSH worker and drops its output only after it commits.
test("exit 127 without a reply does not prove a remote mutation was rejected", async () => {
  const fixture = await startSshFixture({
    python3: path.resolve("tests/integration/fixtures/ssh-drop-reply.py"),
  });
  try {
    const backend = new SshBackend({
      id: "fixture",
      host: "fixture",
      workspace: fixture.workspace,
      configFile: fixture.config,
    });
    const file = `${fixture.workspace}/drop-owned.txt`;
    const before = await backend.write(file, Buffer.from("before\n"), null);
    const failure: unknown = await backend
      .write(file, Buffer.from("after\n"), before)
      .catch((error: unknown) => error);
    expect((await backend.read(file)).bytes.toString("utf8")).toBe("after\n");
    // The pooled channel has no mutation receipt even though the write committed.
    expect(failure).toMatchObject({ effect: "unknown" });
    await expect(backend.write(file, Buffer.from("retry\n"), before)).rejects.toMatchObject({
      code: "CONFLICT",
      effect: "not-applied",
    });
    expect((await backend.read(file)).bytes.toString("utf8")).toBe("after\n");
  } finally {
    await fixture.stop();
  }
}, 60_000);
