import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { wslInteropEnv } from "#unity/wsl-interop.ts";

void test("WSL selects a live fallback when the preferred socket is dead", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "unity-interop-"));
  try {
    const dead = path.join(dir, "1_interop");
    const live = path.join(dir, "2_interop");
    const probe = path.join(dir, "cmd.exe");
    await writeFile(dead, "");
    await writeFile(live, "");
    await writeFile(probe, `#!/bin/sh\n[ "$WSL_INTEROP" = "$LIVE_SOCKET" ]\n`, { mode: 0o755 });
    const env = { ...process.env, WSL_INTEROP: dead, LIVE_SOCKET: live };
    assert.equal((await wslInteropEnv(env, { directory: dir, probe })).WSL_INTEROP, live);
    assert.equal(env.WSL_INTEROP, dead);
    await assert.rejects(
      wslInteropEnv({ ...env, LIVE_SOCKET: "" }, { directory: dir, probe }),
      (error: Error) => error.message.includes(dead) && error.message.includes(live),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
