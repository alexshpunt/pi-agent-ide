import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import agentData from "#agent-data/index.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { gitRepository, lastCommitFiles, temporaryFolder } from "#agent-data-tests/support.ts";

vi.setConfig({ testTimeout: 60_000 });

describe("agent data extension", () => {
  it("loads without Linear, Supabase or any config and registers nothing", () => {
    const calls: string[] = [];
    const pi = new Proxy({}, { get: (_target, name) => () => calls.push(String(name)) });
    agentData(pi as ExtensionAPI);
    expect(calls).toEqual([]);
  });
});

describe("local store folders", () => {
  it("commits through a symlinked folder", async () => {
    const { repository, folder, dispose } = await gitRepository("symlinked");
    const link = await temporaryFolder("alias");
    try {
      await mkdir(folder, { recursive: true });
      const alias = path.join(link.folder, "alias");
      await symlink(folder, alias);
      const providers = createLocalProviders({ folder: alias, taskPrefix: "AGENT" });
      await providers.tasks.create({ title: "Through the alias" });
      expect(lastCommitFiles(repository)).toEqual(["A\tdata/tasks/AGENT-1/task.md"]);
    } finally {
      await link.dispose();
      await dispose();
    }
  });
});
