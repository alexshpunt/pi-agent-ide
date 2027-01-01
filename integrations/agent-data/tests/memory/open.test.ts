import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MemoryDomain } from "#agent-data/memory/domain.ts";
import { legacyStores, openMemory } from "#agent-data/memory/open.ts";
import { temporaryFolder } from "#agent-data-tests/support.ts";
import { catalog, record } from "./support.ts";

vi.setConfig({ testTimeout: 60_000 });

async function setup() {
  const { folder: root, dispose } = await temporaryFolder("memory-open");
  const project = path.join(root, "project");
  const store = path.join(root, "old-store");
  const data = path.join(root, "agent-data");
  await mkdir(project);
  await mkdir(path.join(store, "toys"), { recursive: true });
  await writeFile(path.join(store, "toys", "_catalog.md"), catalog());
  await writeFile(path.join(store, "toys", "kite.md"), record());
  const file = path.join(root, "pi-agent-data.json");
  const legacyFile = path.join(root, "pi-agent-memory.json");
  return {
    root,
    project,
    store,
    data,
    file,
    legacyFile,
    writeConfig: (config: unknown) => writeFile(file, JSON.stringify(config)),
    writeLegacy: (config: unknown) => writeFile(legacyFile, JSON.stringify(config)),
    dispose,
  };
}

describe("opening the memory of a project", () => {
  it("has no memory without a config or a legacy entry", async () => {
    const { project, file, legacyFile, dispose } = await setup();
    try {
      expect(await openMemory(project, { file, legacyFile })).toEqual({ kind: "none" });
    } finally {
      await dispose();
    }
  });

  it("keeps an existing pi-agent-memory.json store working in place", async () => {
    const { project, store, file, legacyFile, writeLegacy, dispose } = await setup();
    try {
      await writeLegacy({ projects: { [project]: [store] } });
      const opened = await openMemory(project, { file, legacyFile });
      expect(opened).toMatchObject({ kind: "ready", source: "legacy" });
      if (opened.kind !== "ready") throw new Error("not ready");
      const domain = new MemoryDomain(opened.provider);
      expect((await domain.read("memory://")).text).toContain("memory://toys (1 record)");
      expect((await domain.read("memory://toys/kite")).text).toBe(record());
    } finally {
      await dispose();
    }
  });

  it("opens the memory of Circus in place of an old store", async () => {
    const { project, store, file, legacyFile, writeLegacy, dispose } = await setup();
    try {
      await writeLegacy({ projects: { [project]: [store] } });
      await writeFile(
        file,
        JSON.stringify({ projects: { [project]: { providers: { memory: "circus" } } } }),
      );
      const hc = () => async () => ({
        catalogs: [{ name: "garden", description: "What grows" }],
        records: [{ id: "m1", version: 1, catalog: "garden", name: "rose" }],
      });
      const env = { PI_CODING_AGENT_DIR: project };
      const opened = await openMemory(project, { file, legacyFile, env, hc });
      expect(opened).toMatchObject({ kind: "ready", source: "circus", root: undefined });
      if (opened.kind !== "ready") throw new Error("not ready");
      expect(await opened.provider.listCatalogs()).toEqual(["garden"]);
    } finally {
      await dispose();
    }
  });

  it("reports a legacy project with several stores as unavailable", async () => {
    const { project, store, root, file, legacyFile, writeLegacy, dispose } = await setup();
    try {
      await writeLegacy({ projects: { [project]: [store, path.join(root, "other")] } });
      expect(await openMemory(project, { file, legacyFile })).toMatchObject({
        kind: "unavailable",
      });
    } finally {
      await dispose();
    }
  });

  it("matches only the exact working directory in the legacy file", async () => {
    const { project, store, root, legacyFile, writeLegacy, dispose } = await setup();
    try {
      const nested = path.join(project, "nested");
      await mkdir(nested);
      await writeLegacy({ projects: { [project]: [store] } });
      expect(await legacyStores(project, legacyFile)).toEqual([store]);
      expect(await legacyStores(nested, legacyFile)).toBeUndefined();
      expect(await legacyStores(root, legacyFile)).toBeUndefined();
      expect(await legacyStores(project, path.join(root, "absent.json"))).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it("uses the local provider of pi-agent-data.json, with its memory folder", async () => {
    const { project, data, file, legacyFile, writeConfig, writeLegacy, store, dispose } =
      await setup();
    try {
      await writeLegacy({ projects: { [project]: [store] } });
      await writeConfig({
        projects: {
          [project]: {
            providers: { memory: "local" },
            local: { folder: data, memoryFolder: "notes/memory" },
          },
        },
      });
      const opened = await openMemory(project, { file, legacyFile });
      expect(opened).toMatchObject({ kind: "ready", source: "config" });
      if (opened.kind !== "ready") throw new Error("not ready");
      expect(opened.root).toBe(path.join(data, "notes", "memory"));
      const domain = new MemoryDomain(opened.provider);
      await domain.write("memory://toys/_catalog", catalog());
      await domain.write("memory://toys/kite", record());
      expect((await domain.read("memory://toys/kite")).text).toBe(record());
      // The legacy store is untouched while the config chooses another place.
      expect(await legacyStores(project, legacyFile)).toEqual([store]);
    } finally {
      await dispose();
    }
  });

  it("leaves memory alone when the config moves other domains only", async () => {
    const { project, data, file, legacyFile, writeConfig, dispose } = await setup();
    try {
      await writeConfig({
        projects: { [project]: { providers: { tasks: "local" }, local: { folder: data } } },
      });
      expect(await openMemory(project, { file, legacyFile })).toEqual({ kind: "none" });
    } finally {
      await dispose();
    }
  });

  it("rejects a memory folder that escapes or collides with the task folder", async () => {
    const { project, data, file, legacyFile, writeConfig, dispose } = await setup();
    try {
      // oxlint-disable-next-line repo/no-parent-paths -- a folder that escapes the store
      for (const memoryFolder of ["../up", "/abs", "tasks", "a//b", ""]) {
        await writeConfig({
          projects: {
            [project]: { providers: { memory: "local" }, local: { folder: data, memoryFolder } },
          },
        });
        await expect(openMemory(project, { file, legacyFile })).rejects.toMatchObject({
          code: "AGENT_DATA_CONFIG_INVALID",
        });
      }
    } finally {
      await dispose();
    }
  });
});
