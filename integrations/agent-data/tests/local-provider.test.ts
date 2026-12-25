import { chmod, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { openGit, openPlain } from "#agent-data-tests/local-fixtures.ts";
import {
  commitCount,
  expectCode,
  git,
  gitRepository,
  lastCommitFiles,
  temporaryFolder,
} from "#agent-data-tests/support.ts";

describe("local provider layout", () => {
  it("stores each domain as Markdown files with front matter", async () => {
    const { providers, dispose } = await openPlain();
    try {
      const { task } = await providers.tasks.create({
        title: "Layout",
        description: "Body text",
        labels: ["x"],
      });
      await providers.tasks.addComment(task.id, { body: "Hello", author: "alex" });
      await providers.state.writeSection(task.id, "state", "Current", {
        expectedVersion: 0,
        author: "agent",
      });
      await providers.state.writeSection(task.id, "state", "Next", {
        expectedVersion: 1,
        author: "agent",
      });
      await providers.milestones.append(task.id, { body: "Step", author: "agent" });
      await providers.memory.write({ name: "note" }, "---\nkind: fact\n---\n", {
        expectedVersion: null,
      });
      const folder = providers.store.folder;
      expect(await readFile(path.join(folder, "tasks/AGENT-1/task.md"), "utf8")).toMatch(
        /^---\nid: AGENT-1\ntitle: Layout\nstatus: Backlog\nlabels:\n {2}- x\ncreated_at: .+\nupdated_at: .+\nversion: 1\n---\n\nBody text$/u,
      );
      expect(await readFile(path.join(folder, "tasks/AGENT-1/comments/000001.md"), "utf8")).toMatch(
        /^---\nid: 1\nauthor: alex\n/u,
      );
      expect(await readFile(path.join(folder, "tasks/AGENT-1/state/state.md"), "utf8")).toMatch(
        /^---\nversion: 2\n[\s\S]*---\n\nNext$/u,
      );
      expect(
        await readFile(path.join(folder, "tasks/AGENT-1/state/state.history/1.md"), "utf8"),
      ).toMatch(/^---\nversion: 1\n[\s\S]*---\n\nCurrent$/u);
      expect(
        await readFile(path.join(folder, "tasks/AGENT-1/milestones/000001.md"), "utf8"),
      ).toMatch(/^---\nid: 1\nauthor: agent\n/u);
      expect(await readFile(path.join(folder, "memory/note.md"), "utf8")).toBe(
        "---\nkind: fact\n---\n",
      );
    } finally {
      await dispose();
    }
  });

  it("numbers new tasks after the highest identifier of its prefix, including ones that only hold state", async () => {
    const { providers, dispose } = await openPlain();
    try {
      await providers.state.writeSection("AGENT-7", "state", "x", {
        expectedVersion: 0,
        author: "agent",
      });
      await providers.state.writeSection("OTHER-9", "state", "x", {
        expectedVersion: 0,
        author: "agent",
      });
      expect((await providers.tasks.create({ title: "Next" })).task.id).toBe("AGENT-8");
    } finally {
      await dispose();
    }
  });

  it("rejects a task prefix that is not upper case letters and digits", () => {
    expect(() =>
      createLocalProviders({ folder: "/tmp/never-created", taskPrefix: "agent" }),
    ).toThrowError(expect.objectContaining({ code: "AGENT_DATA_CONFIG_INVALID" }));
  });

  it("refuses a symbolic link in place of a stored file", async () => {
    const { providers, dispose } = await openPlain();
    const outside = await temporaryFolder("outside");
    try {
      const { task } = await providers.tasks.create({ title: "Linked" });
      const secret = path.join(outside.folder, "secret.md");
      await writeFile(secret, "---\nid: X-1\n---\n");
      const card = path.join(providers.store.folder, "tasks", task.id, "task.md");
      await rm(card);
      await symlink(secret, card);
      await expectCode(providers.tasks.get(task.id), "AGENT_DATA_CORRUPT_FILE");
    } finally {
      await outside.dispose();
      await dispose();
    }
  });

  it("reports a damaged file instead of guessing", async () => {
    const { providers, dispose } = await openPlain();
    try {
      const { task } = await providers.tasks.create({ title: "Damaged" });
      await writeFile(
        path.join(providers.store.folder, "tasks", task.id, "task.md"),
        "no front matter",
      );
      await expectCode(providers.tasks.get(task.id), "AGENT_DATA_CORRUPT_FILE");
    } finally {
      await dispose();
    }
  });
});

describe("local provider history in Git", () => {
  it("commits each change as one commit of exactly its files, with the session recorded", async () => {
    const { providers, repository, dispose } = await openGit();
    try {
      const { task, commit } = await providers.tasks.create({ title: "Committed" });
      expect(commit).toMatch(/^[0-9a-f]{7,}$/u);
      expect(commitCount(repository)).toBe(2);
      expect(lastCommitFiles(repository)).toEqual(["A\tdata/tasks/AGENT-1/task.md"]);
      expect(git(repository, "log", "-1", "--format=%B")).toMatch(
        /^Task AGENT-1: create\n\nPi-Session: s-1\n/u,
      );

      await providers.state.writeSection(task.id, "state", "one", {
        expectedVersion: 0,
        author: "agent",
      });
      expect(lastCommitFiles(repository)).toEqual(["A\tdata/tasks/AGENT-1/state/state.md"]);
      const second = await providers.state.writeSection(task.id, "state", "two", {
        expectedVersion: 1,
        author: "agent",
      });
      expect(second.commit).toBe(git(repository, "rev-parse", "--short", "HEAD").trim());
      expect(lastCommitFiles(repository)).toEqual([
        "A\tdata/tasks/AGENT-1/state/state.history/1.md",
        "M\tdata/tasks/AGENT-1/state/state.md",
      ]);
      expect(git(repository, "status", "--porcelain")).toBe("");
      const before = commitCount(repository);
      await providers.state.writeSection(task.id, "state", "two", {
        expectedVersion: 2,
        author: "agent",
      });
      await providers.tasks.update(task.id, { title: "Committed" });
      expect(commitCount(repository)).toBe(before);
    } finally {
      await dispose();
    }
  });

  it("leaves the user's other staged and modified files out of the commit", async () => {
    const { providers, repository, dispose } = await openGit();
    try {
      await writeFile(path.join(repository, "notes.txt"), "staged");
      git(repository, "add", "notes.txt");
      await writeFile(path.join(repository, "other.txt"), "untracked");
      await providers.milestones.append("AGENT-1", { body: "Step", author: "agent" });
      expect(lastCommitFiles(repository)).toEqual(["A\tdata/tasks/AGENT-1/milestones/000001.md"]);
      expect(git(repository, "status", "--porcelain")).toBe("A  notes.txt\n?? other.txt\n");
    } finally {
      await dispose();
    }
  });

  it("restores the files and fails with a stable code when Git refuses the commit", async () => {
    const { providers, repository, dispose } = await openGit();
    try {
      const { task } = await providers.tasks.create({ title: "Hooked" });
      await providers.state.writeSection(task.id, "state", "kept", {
        expectedVersion: 0,
        author: "agent",
      });
      const hook = path.join(repository, ".git", "hooks", "pre-commit");
      await writeFile(hook, "#!/bin/sh\necho refused >&2\nexit 1\n");
      await chmod(hook, 0o755);
      const before = commitCount(repository);

      const error = await expectCode(
        providers.state.writeSection(task.id, "state", "lost", {
          expectedVersion: 1,
          author: "agent",
        }),
        "AGENT_DATA_COMMIT_FAILED",
      );
      expect(error.effect).toBe("not-applied");
      await expectCode(
        providers.tasks.create({ title: "Never saved" }),
        "AGENT_DATA_COMMIT_FAILED",
      );
      await expectCode(
        providers.milestones.append(task.id, { body: "never", author: "agent" }),
        "AGENT_DATA_COMMIT_FAILED",
      );

      expect(commitCount(repository)).toBe(before);
      expect(git(repository, "status", "--porcelain")).toBe("");
      expect((await providers.state.readSection(task.id, "state"))?.body).toBe("kept");
      expect(await providers.state.history(task.id, "state")).toHaveLength(1);
      expect(await providers.milestones.list(task.id)).toEqual([]);
      expect((await providers.tasks.list()).tasks).toHaveLength(1);
      await rm(hook);
      expect(
        await providers.state.writeSection(task.id, "state", "saved", {
          expectedVersion: 1,
          author: "agent",
        }),
      ).toMatchObject({ version: 2 });
    } finally {
      await dispose();
    }
  });

  it("saves into the first commit of a new repository", async () => {
    const { folder, dispose } = await temporaryFolder("fresh");
    try {
      git(folder, "init", "--quiet");
      git(folder, "config", "user.name", "Test");
      git(folder, "config", "user.email", "test@example.com");
      const providers = createLocalProviders({
        folder: path.join(folder, "data"),
        taskPrefix: "AGENT",
      });
      await providers.tasks.create({ title: "First" });
      expect(commitCount(folder)).toBe(1);
    } finally {
      await dispose();
    }
  });
});

describe("local provider outside Git", () => {
  it("just saves the files and still keeps the version history", async () => {
    const { providers, dispose } = await openPlain();
    try {
      const saved = await providers.state.writeSection("AGENT-1", "state", "one", {
        expectedVersion: 0,
        author: "agent",
      });
      expect(saved.commit).toBeUndefined();
      await providers.state.writeSection("AGENT-1", "state", "two", {
        expectedVersion: 1,
        author: "agent",
      });
      expect((await providers.state.readVersion("AGENT-1", "state", 1)).body).toBe("one");
      expect(await providers.state.history("AGENT-1", "state")).toHaveLength(2);
    } finally {
      await dispose();
    }
  });

  it("treats a folder that its repository ignores like a plain folder", async () => {
    const { repository, dispose } = await gitRepository("ignored");
    try {
      await writeFile(path.join(repository, ".gitignore"), "data/\n");
      const providers = createLocalProviders({
        folder: path.join(repository, "data"),
        taskPrefix: "AGENT",
      });
      const before = commitCount(repository);
      const { commit } = await providers.tasks.create({ title: "Ignored" });
      expect(commit).toBeUndefined();
      expect(commitCount(repository)).toBe(before);
      expect((await providers.tasks.get("AGENT-1")).title).toBe("Ignored");
    } finally {
      await dispose();
    }
  });
});
