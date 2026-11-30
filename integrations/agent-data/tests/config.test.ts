import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { configPath, resolveConfig } from "#agent-data/config.ts";
import { resolveProviders } from "#agent-data/resolve.ts";
import { expectCode, git, gitRepository, temporaryFolder } from "./support.ts";

vi.setConfig({ testTimeout: 60_000 });

async function setup(): Promise<{
  root: string;
  project: string;
  data: string;
  file: string;
  write: (config: unknown) => Promise<void>;
  dispose: () => Promise<void>;
}> {
  const { folder: root, dispose } = await temporaryFolder("config");
  const project = path.join(root, "project");
  const data = path.join(root, "agent-data");
  await mkdir(project);
  const file = path.join(root, "config", "pi-agent-data.json");
  await mkdir(path.dirname(file));
  return {
    root,
    project,
    data,
    file,
    write: (config) => writeFile(file, JSON.stringify(config)),
    dispose,
  };
}

const ALL_DEFAULT = {
  tasks: "default",
  state: "default",
  milestones: "default",
  memory: "default",
};

describe("agent data config", () => {
  it("lives next to the other Pi agent configs", () => {
    expect(configPath({ PI_CODING_AGENT_DIR: "/agent" })).toBe("/agent/config/pi-agent-data.json");
  });
  it("takes another file from the environment", () => {
    expect(
      configPath({ PI_CODING_AGENT_DIR: "/agent", PI_AGENT_DATA_CONFIG: "/elsewhere/data.json" }),
    ).toBe("/elsewhere/data.json");
  });

  it("leaves every domain on today's behavior without a file or an entry", async () => {
    const { project, file, write, dispose } = await setup();
    try {
      expect(await resolveConfig(project, { file })).toEqual({
        project: undefined,
        providers: ALL_DEFAULT,
        local: undefined,
      });
      await write({
        projects: {
          "/somewhere/else": { providers: { tasks: "local" }, local: { folder: "/data" } },
        },
      });
      expect((await resolveConfig(project, { file })).providers).toEqual(ALL_DEFAULT);
      expect(await resolveProviders(project, { file })).toMatchObject({ providers: {} });
    } finally {
      await dispose();
    }
  });

  it("discovers the nearest Linear binding only with the global opt-in and no project override", async () => {
    const { root, project, file, write, dispose } = await setup();
    try {
      const child = path.join(project, "manager");
      await mkdir(child);
      await writeFile(
        path.join(root, ".linear-project"),
        JSON.stringify({ workspace: "acme", project: "Outer" }),
      );
      await writeFile(
        path.join(project, ".linear-project"),
        JSON.stringify({ workspace: "acme", project: "Inner" }),
      );
      await write({});
      expect((await resolveConfig(child, { file })).providers.tasks).toBe("default");
      await write({ linearProjectTasks: true });
      expect(await resolveConfig(child, { file })).toMatchObject({
        providers: { tasks: "linear" },
        linearProject: { workspace: "acme", project: "Inner" },
      });
      await write({
        linearProjectTasks: true,
        projects: { [project]: { providers: { tasks: "default" } } },
      });
      expect((await resolveConfig(child, { file })).providers.tasks).toBe("default");
      await write({ linearProjectTasks: "yes" });
      await expectCode(resolveConfig(child, { file }), "AGENT_DATA_CONFIG_INVALID");
    } finally {
      await dispose();
    }
  });

  it("rejects a malformed nearest Linear binding instead of falling back", async () => {
    const { root, project, file, write, dispose } = await setup();
    try {
      await writeFile(
        path.join(root, ".linear-project"),
        JSON.stringify({ workspace: "acme", project: "Outer" }),
      );
      await writeFile(path.join(project, ".linear-project"), JSON.stringify({ workspace: "acme" }));
      await write({ linearProjectTasks: true });
      await expectCode(resolveConfig(project, { file }), "AGENT_DATA_CONFIG_INVALID");
    } finally {
      await dispose();
    }
  });

  it("chooses the provider of each domain and the local settings of the project", async () => {
    const { project, data, file, write, dispose } = await setup();
    try {
      await write({
        projects: {
          [project]: {
            providers: { tasks: "local", state: "local", memory: "local", milestones: "supabase" },
            local: { folder: data, taskPrefix: "AGENT" },
          },
        },
      });
      const config = await resolveConfig(project, { file });
      expect(config).toEqual({
        project,
        providers: { tasks: "local", state: "local", milestones: "supabase", memory: "local" },
        local: { folder: data, taskPrefix: "AGENT" },
      });
      const { providers } = await resolveProviders(project, { file });
      expect(Object.keys(providers).sort()).toEqual(["memory", "state", "tasks"]);
      expect((await providers.tasks?.create({ title: "From config" }))?.task.id).toBe("AGENT-1");
    } finally {
      await dispose();
    }
  });

  it("matches the project's canonical directory, a folder inside it, and a linked Git worktree", async () => {
    const { root, project, data, file, write, dispose } = await setup();
    try {
      const alias = path.join(root, "alias");
      await symlink(project, alias);
      await mkdir(path.join(project, "sub"));
      await write({
        projects: { [alias]: { providers: { tasks: "local" }, local: { folder: data } } },
      });
      expect((await resolveConfig(project, { file })).providers.tasks).toBe("local");
      expect((await resolveConfig(path.join(alias, "sub"), { file })).providers.tasks).toBe(
        "local",
      );
      expect((await resolveConfig(project, { file })).local?.taskPrefix).toBe("TASK");
    } finally {
      await dispose();
    }

    const repo = await gitRepository("worktree-project");
    const config = await setup();
    try {
      const worktree = path.join(config.root, "linked-worktree");
      git(repo.repository, "worktree", "add", "--quiet", "-b", "task", worktree);
      await config.write({
        projects: {
          [repo.repository]: { providers: { state: "local" }, local: { folder: config.data } },
        },
      });
      expect((await resolveConfig(worktree, { file: config.file })).providers.state).toBe("local");
    } finally {
      await config.dispose();
      await repo.dispose();
    }
  });

  it("refuses a local folder inside the project or its repository", async () => {
    const { project, file, write, dispose } = await setup();
    const repo = await gitRepository("inside");
    try {
      await write({
        projects: {
          [project]: {
            providers: { tasks: "local" },
            local: { folder: path.join(project, "data") },
          },
        },
      });
      await expectCode(resolveConfig(project, { file }), "AGENT_DATA_CONFIG_INVALID");
      await write({
        projects: { [project]: { providers: { tasks: "local" }, local: { folder: project } } },
      });
      await expectCode(resolveConfig(project, { file }), "AGENT_DATA_CONFIG_INVALID");
      await write({
        projects: {
          [repo.repository]: { providers: { tasks: "local" }, local: { folder: repo.folder } },
        },
      });
      await expectCode(resolveConfig(repo.repository, { file }), "AGENT_DATA_CONFIG_INVALID");
    } finally {
      await repo.dispose();
      await dispose();
    }
  });

  it.each([
    [
      "a provider no domain supports",
      { providers: { memory: "linear" }, local: { folder: "/data" } },
    ],
    ["an unknown domain", { providers: { notes: "local" }, local: { folder: "/data" } }],
    ["a local provider without a folder", { providers: { tasks: "local" } }],
    ["a relative folder", { providers: { tasks: "local" }, local: { folder: "data" } }],
    [
      "a bad task prefix",
      { providers: { tasks: "local" }, local: { folder: "/data", taskPrefix: "agent" } },
    ],
    [
      "local settings no domain uses",
      {
        providers: { tasks: "linear" },
        local: { folder: "/data" },
        linear: { workspace: "acme", team: "APP" },
      },
    ],
    ["the Linear provider without Linear settings", { providers: { tasks: "linear" } }],
    [
      "Linear settings without the Linear provider",
      {
        providers: { tasks: "local" },
        local: { folder: "/data" },
        linear: { workspace: "acme", team: "APP" },
      },
    ],
    [
      "a Linear workspace that is not a slug",
      { providers: { tasks: "linear" }, linear: { workspace: "a b", team: "APP" } },
    ],
    [
      "a Linear entry without a team",
      { providers: { tasks: "linear" }, linear: { workspace: "acme" } },
    ],
    ["an unknown key", { providers: {}, folder: "/data" }],
  ])("rejects %s", async (_label, entry) => {
    const { project, file, write, dispose } = await setup();
    try {
      await write({ projects: { [project]: entry } });
      await expectCode(resolveConfig(project, { file }), "AGENT_DATA_CONFIG_INVALID");
    } finally {
      await dispose();
    }
  });

  it("resolves the Linear settings of a project that chooses the Linear task provider", async () => {
    const { project, file, write, dispose } = await setup();
    try {
      await write({
        projects: {
          [project]: {
            providers: { tasks: "linear" },
            linear: { workspace: "acme", team: "APP" },
          },
        },
      });
      const resolved = await resolveConfig(project, { file });
      expect(resolved.providers.tasks).toBe("linear");
      expect(resolved.linear).toEqual({ workspace: "acme", team: "APP" });
      expect(resolved.local).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it("rejects a file that is not valid JSON or has a relative project key", async () => {
    const { project, file, write, dispose } = await setup();
    try {
      await writeFile(file, "{ nope");
      await expectCode(resolveConfig(project, { file }), "AGENT_DATA_CONFIG_INVALID");
      await write({ projects: { "relative/project": {} } });
      await expectCode(resolveConfig(project, { file }), "AGENT_DATA_CONFIG_INVALID");
    } finally {
      await dispose();
    }
  });
});
