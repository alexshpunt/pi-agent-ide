import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SupabaseMilestoneProvider, SupabaseStateProvider } from "#agent-data/supabase/provider.ts";
import { LocalStateProvider } from "#agent-data/local/state.ts";
import { createStoreResolver } from "#agent-data/task-state/stores.ts";
import { temporaryFolder } from "#agent-data-tests/support.ts";

async function project(providers: Record<string, string>) {
  const { folder, dispose } = await temporaryFolder("stores");
  const cwd = path.join(folder, "project");
  await mkdir(cwd);
  const file = path.join(folder, "agent-data.json");
  await writeFile(
    file,
    JSON.stringify({
      projects: {
        [cwd]: { providers, local: { folder: path.join(folder, "data"), taskPrefix: "APP" } },
      },
    }),
  );
  return { cwd, file, folder, dispose };
}

describe("task state store resolver", () => {
  it("sends a project to the local folder its config names", async () => {
    const { cwd, file, dispose } = await project({ state: "local", milestones: "local" });
    try {
      const stores = await createStoreResolver({ file })(cwd);
      expect(stores.state).toBeInstanceOf(LocalStateProvider);
      expect(stores.state.mirror).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it("uses Supabase for default, for supabase and for a project without a config", async () => {
    const { cwd, file, folder, dispose } = await project({ tasks: "local", memory: "local" });
    try {
      const resolve = createStoreResolver({ file });
      expect((await resolve(cwd)).state).toBeInstanceOf(SupabaseStateProvider);
      expect((await resolve(folder)).state).toBeInstanceOf(SupabaseStateProvider);
      expect((await resolve(cwd)).state.mirror).toBeDefined();
    } finally {
      await dispose();
    }
  });

  it("can keep state local and milestones in Supabase", async () => {
    const { cwd, file, dispose } = await project({ state: "local", milestones: "supabase" });
    try {
      const stores = await createStoreResolver({ file })(cwd);
      expect(stores.state).toBeInstanceOf(LocalStateProvider);
      expect(stores.milestones).toBeInstanceOf(SupabaseMilestoneProvider);
    } finally {
      await dispose();
    }
  });

  it("does not reuse a project-bound provider for an explicit team of the same name", async () => {
    const { cwd, file, dispose } = await project({});
    try {
      await writeFile(
        path.join(cwd, ".linear-project"),
        JSON.stringify({ workspace: "acme", project: "TEAM" }),
      );
      await writeFile(file, JSON.stringify({ linearProjectTasks: true }));
      const resolve = createStoreResolver({ file });
      const bound = await resolve(cwd);
      await writeFile(
        file,
        JSON.stringify({
          projects: {
            [cwd]: { providers: { tasks: "linear" }, linear: { workspace: "acme", team: "TEAM" } },
          },
        }),
      );
      const explicit = await resolve(cwd);
      expect(explicit.tasks).not.toBe(bound.tasks);
      expect(explicit.key).not.toBe(bound.key);
    } finally {
      await dispose();
    }
  });

  it("reuses the local providers between calls so their caches survive", async () => {
    const { cwd, file, dispose } = await project({ state: "local", milestones: "local" });
    try {
      const resolve = createStoreResolver({ file });
      expect((await resolve(cwd)).state).toBe((await resolve(cwd)).state);
    } finally {
      await dispose();
    }
  });
});
