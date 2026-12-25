import { chmod, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AgentDataError } from "#agent-data/errors.ts";
import { applyChanges, readTextIfExists } from "#agent-data/storage/change-set.ts";
import { commitCount, git, gitRepository, lastCommitFiles, temporaryFolder } from "./support.ts";

vi.setConfig({ testTimeout: 60_000 });

// The commit behavior pi-agent-memory had in its own store, now shared by the local provider.
describe("applyChanges in a Git work tree", () => {
  it("makes one commit of exactly the changed files, with trailers", async () => {
    const { repository, folder, dispose } = await gitRepository("changes");
    try {
      const file = (name: string): string => path.join(folder, name);
      const options = { root: folder, trailers: { "Pi-Session": "s-1" } };
      const created = await applyChanges(
        [
          { path: file("a/one.md"), text: "one" },
          { path: file("a/two.md"), text: "two" },
        ],
        { ...options, subject: "Add two files" },
      );
      expect(created.commit).toMatch(/^[0-9a-f]{7,}$/u);
      expect(commitCount(repository)).toBe(2);
      expect(git(repository, "log", "-1", "--format=%B")).toBe(
        "Add two files\n\nPi-Session: s-1\n\n",
      );
      expect(lastCommitFiles(repository)).toEqual(["A\tdata/a/one.md", "A\tdata/a/two.md"]);

      await applyChanges([{ path: file("a/one.md"), text: "uno" }], {
        ...options,
        subject: "Update one",
      });
      expect(lastCommitFiles(repository)).toEqual(["M\tdata/a/one.md"]);

      await applyChanges(
        [
          { path: file("a/one.md"), text: undefined },
          { path: file("b/uno.md"), text: "uno" },
        ],
        { ...options, subject: "Move one" },
      );
      expect(git(repository, "show", "--name-status", "--format=", "HEAD").trim()).toBe(
        "R100\tdata/a/one.md\tdata/b/uno.md",
      );

      await applyChanges([{ path: file("b/uno.md"), text: undefined }], {
        ...options,
        subject: "Delete uno",
      });
      expect(commitCount(repository)).toBe(5);
      expect(git(repository, "status", "--porcelain")).toBe("");
      expect(await readdir(folder)).toEqual(["a"]);
    } finally {
      await dispose();
    }
  });

  it("makes no commit when the files already equal HEAD", async () => {
    const { repository, folder, dispose } = await gitRepository("noop");
    try {
      const change = [{ path: path.join(folder, "same.md"), text: "same" }];
      await applyChanges(change, { root: folder, subject: "Add" });
      const before = commitCount(repository);
      const again = await applyChanges(change, { root: folder, subject: "Add again" });
      expect(again.commit).toBeUndefined();
      expect(commitCount(repository)).toBe(before);
    } finally {
      await dispose();
    }
  });

  it("deletes a file that was never committed without a commit", async () => {
    const { repository, folder, dispose } = await gitRepository("untracked");
    try {
      const file = path.join(folder, "loose.md");
      await writeFile(file, "made by a shell command");
      const before = commitCount(repository);
      const result = await applyChanges([{ path: file, text: undefined }], {
        root: folder,
        subject: "Delete",
      });
      expect(result.commit).toBeUndefined();
      expect(commitCount(repository)).toBe(before);
      expect(await readTextIfExists(file)).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it("commits only its paths and leaves the user's staged and modified files alone", async () => {
    const { repository, folder, dispose } = await gitRepository("unrelated");
    try {
      await writeFile(path.join(repository, "tracked.txt"), "v1");
      git(repository, "add", "tracked.txt");
      git(repository, "commit", "--quiet", "-m", "Track");
      await writeFile(path.join(repository, "tracked.txt"), "v2");
      await writeFile(path.join(repository, "staged.txt"), "staged");
      git(repository, "add", "staged.txt");
      await applyChanges([{ path: path.join(folder, "x.md"), text: "x" }], {
        root: folder,
        subject: "Add x",
      });
      expect(lastCommitFiles(repository)).toEqual(["A\tdata/x.md"]);
      expect(git(repository, "status", "--porcelain")).toBe("A  staged.txt\n M tracked.txt\n");
    } finally {
      await dispose();
    }
  });

  it("restores every file and fails with a stable code when a hook refuses the commit", async () => {
    const { repository, folder, dispose } = await gitRepository("refused");
    try {
      const kept = path.join(folder, "kept.md");
      const gone = path.join(folder, "nested", "gone.md");
      await applyChanges(
        [
          { path: kept, text: "kept" },
          { path: gone, text: "gone" },
        ],
        { root: folder, subject: "Seed" },
      );
      const hook = path.join(repository, ".git", "hooks", "pre-commit");
      await writeFile(hook, "#!/bin/sh\nexit 1\n");
      await chmod(hook, 0o755);
      const before = commitCount(repository);
      const failure = await applyChanges(
        [
          { path: kept, text: "changed" },
          { path: gone, text: undefined },
          { path: path.join(folder, "fresh", "new.md"), text: "new" },
        ],
        { root: folder, subject: "Refused" },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(AgentDataError);
      expect((failure as AgentDataError).code).toBe("AGENT_DATA_COMMIT_FAILED");
      expect(await readFile(kept, "utf8")).toBe("kept");
      expect(await readFile(gone, "utf8")).toBe("gone");
      expect(await readdir(folder)).toEqual(["kept.md", "nested"]);
      expect(commitCount(repository)).toBe(before);
      expect(git(repository, "status", "--porcelain")).toBe("");
      await rm(hook);
    } finally {
      await dispose();
    }
  });
});

describe("applyChanges outside Git", () => {
  it("saves the files atomically and returns no commit", async () => {
    const { folder, dispose } = await temporaryFolder("plain-changes");
    try {
      const file = path.join(folder, "deep", "er", "file.md");
      const result = await applyChanges([{ path: file, text: "text" }], {
        root: folder,
        subject: "Add",
      });
      expect(result).toEqual({ subject: "Add" });
      expect(await readFile(file, "utf8")).toBe("text");
      expect(await readdir(path.dirname(file))).toEqual(["file.md"]);
      await applyChanges([{ path: file, text: undefined }], { root: folder, subject: "Delete" });
      expect(await readdir(folder)).toEqual([]);
    } finally {
      await dispose();
    }
  });

  it("restores earlier files when a later write fails", async () => {
    const { folder, dispose } = await temporaryFolder("plain-failure");
    try {
      const first = path.join(folder, "first.md");
      await writeFile(first, "before");
      await writeFile(path.join(folder, "blocker"), "a file, not a folder");
      await expect(
        applyChanges(
          [
            { path: first, text: "after" },
            { path: path.join(folder, "blocker", "child.md"), text: "x" },
          ],
          { root: folder, subject: "Fails" },
        ),
      ).rejects.toThrow(/ENOTDIR|EEXIST/u);
      expect(await readFile(first, "utf8")).toBe("before");
      expect((await readdir(folder)).sort()).toEqual(["blocker", "first.md"]);
    } finally {
      await dispose();
    }
  });
});
