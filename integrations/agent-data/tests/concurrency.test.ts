import { execFile } from "node:child_process";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { expectCode, gitRepository, temporaryFolder } from "./support.ts";

vi.setConfig({ testTimeout: 120_000 });

const run = promisify(execFile);
const child = path.join(import.meta.dirname, "fixtures", "create-tasks.ts");

async function spawnChildren(
  folder: string,
  kind: string,
  processes: number,
  each: number,
): Promise<string[]> {
  const outputs = await Promise.all(
    Array.from({ length: processes }, () =>
      run(process.execPath, [child, folder, String(each), kind]),
    ),
  );
  return outputs.flatMap(({ stdout }) => JSON.parse(stdout) as string[]);
}

describe("two agents on one folder", () => {
  it("get different task identifiers from separate processes", async () => {
    const { folder, dispose } = await temporaryFolder("concurrent-plain");
    try {
      const ids = await spawnChildren(folder, "tasks", 3, 4);
      expect(new Set(ids).size).toBe(12);
      expect(ids.map((id) => Number(id.slice("AGENT-".length))).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 12 }, (_unused, index) => index + 1),
      );
    } finally {
      await dispose();
    }
  });

  it("keep one commit per change in a Git folder", async () => {
    const { folder, repository, dispose } = await gitRepository("concurrent-git");
    try {
      const ids = await spawnChildren(folder, "tasks", 2, 3);
      expect(new Set(ids).size).toBe(6);
      const count = Number(
        (await run("git", ["-C", repository, "rev-list", "--count", "HEAD"])).stdout,
      );
      expect(count).toBe(1 + 6);
      expect((await run("git", ["-C", repository, "status", "--porcelain"])).stdout).toBe("");
    } finally {
      await dispose();
    }
  });

  it("number milestones without gaps or repeats", async () => {
    const { folder, dispose } = await temporaryFolder("concurrent-milestones");
    try {
      const ids = await spawnChildren(folder, "milestones", 2, 5);
      expect(ids.map(Number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    } finally {
      await dispose();
    }
  });

  it("take over a lock that a crashed process left behind", async () => {
    const { folder, dispose } = await temporaryFolder("stale-lock");
    try {
      const lock = path.join(folder, ".agent-data", "lock");
      await mkdir(lock, { recursive: true });
      await writeFile(
        path.join(lock, "owner.json"),
        JSON.stringify({
          pid: 2 ** 22 + 12345,
          host: hostname(),
          nonce: "dead",
        }),
      );
      const providers = createLocalProviders({ folder, taskPrefix: "AGENT" });
      expect((await providers.tasks.create({ title: "After the crash" })).task.id).toBe("AGENT-1");

      await mkdir(lock, { recursive: true });
      const old = new Date(Date.now() - 120_000);
      await utimes(lock, old, old);
      expect((await providers.tasks.create({ title: "After the stale lock" })).task.id).toBe(
        "AGENT-2",
      );
    } finally {
      await dispose();
    }
  });

  it("give up with a stable code while a live process holds the lock", async () => {
    const { folder, dispose } = await temporaryFolder("busy-lock");
    try {
      const lock = path.join(folder, ".agent-data", "lock");
      await mkdir(lock, { recursive: true });
      await writeFile(
        path.join(lock, "owner.json"),
        JSON.stringify({
          pid: process.pid,
          host: hostname(),
          nonce: "live",
        }),
      );
      // However long a live process on this machine holds the lock, it is not taken over.
      const old = new Date(Date.now() - 120_000);
      await utimes(lock, old, old);
      const providers = createLocalProviders({ folder, taskPrefix: "AGENT", lockTimeoutMs: 300 });
      const error = await expectCode(
        providers.tasks.create({ title: "Blocked" }),
        "AGENT_DATA_LOCK_TIMEOUT",
      );
      expect(error.effect).toBe("not-applied");
      expect((await providers.tasks.list()).tasks).toEqual([]);
    } finally {
      await dispose();
    }
  });
});
