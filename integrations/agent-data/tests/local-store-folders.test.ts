import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { gitRepository, lastCommitFiles, temporaryFolder } from "#agent-data-tests/support.ts";

vi.setConfig({ testTimeout: 60_000 });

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
