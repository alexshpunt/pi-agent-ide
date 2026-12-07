import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { loadWebsearchConfig } from "#src/config.ts";
import { adapter, type AdapterContext } from "#src/credentials-adapter.ts";
import { serperCredentials } from "#src/serper.ts";
import type { JsonObject } from "#src/types.ts";

// The adapter is driven by the Pierdr settings host, whose own tests (pierdr settings-host/test/credentials) cover the
// whole conversation. These tests pin what only this extension can break: the adapter's answer to "which key is in
// effect" must follow the loader that web_search really uses, and a write must leave the rest of the file alone.

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

class TestStore {
  constructor(private readonly file: string) {}
  async read() {
    try {
      const text = await readFile(this.file, "utf8");
      return {
        exists: true,
        object: JSON.parse(text) as JsonObject,
        revision: String(text.length),
      };
    } catch {
      return { exists: false, object: {} as JsonObject, revision: "0" };
    }
  }
  async update(_expected: string | undefined, mutate: (object: JsonObject) => void) {
    const { object } = await this.read();
    mutate(object);
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, `${JSON.stringify(object, null, 2)}\n`);
  }
}

class TestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function machine(environment: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "pi-websearch-credentials-"));
  directories.push(root);
  const agentDir = path.join(root, "agent");
  const projectRoot = path.join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(path.join(projectRoot, ".pi"), { recursive: true });
  const ctx: AdapterContext = {
    agentDir,
    projectRoot,
    home: root,
    env: { observedIn: "test", has: (name: string) => name in environment },
    JsonStore: TestStore,
    SettingsError: TestError,
  };
  const writeGlobal = (value: unknown) =>
    writeFile(path.join(agentDir, "websearch.json"), JSON.stringify(value));
  const writeProject = (value: unknown) =>
    writeFile(path.join(projectRoot, ".pi", "websearch.json"), JSON.stringify(value));
  /** The key web_search would send, from the loader and Serper's own reader. */
  const sent = async () => {
    const loaded = await loadWebsearchConfig({
      cwd: projectRoot,
      agentDirectory: agentDir,
      env: environment,
    });
    if (!loaded.ok) return undefined;
    try {
      return serperCredentials(loaded.config, environment).apiKey;
    } catch {
      return undefined;
    }
  };
  return { ctx, agentDir, writeGlobal, writeProject, sent };
}

const GLOBAL_KEY = "FAKE-global-serper-key-0001";
const PROJECT_KEY = "FAKE-project-serper-key-0002";
const ENV_KEY = "FAKE-env-serper-key-00000003";

describe("web search credentials adapter", () => {
  it("declares two key slots that the host can list without any store access", () => {
    const slots = adapter.credentials();
    expect(slots.map((slot) => slot.id)).toEqual(["serper", "catbox"]);
    for (const slot of slots) {
      expect(slot.kind).toBe("key");
      expect(slot.validation.mode).toBe("none");
      expect(slot.methods[0]?.fields[0]?.secret).toBe(true);
    }
    expect(adapter.extension.id).toBe("pi-web-search");
  });

  const cases: [string, Record<string, string>, { global?: unknown; project?: unknown }, string][] =
    [
      [
        "the environment beats both files",
        { SERPER_API_KEY: ENV_KEY },
        {
          global: { provider: "serper", apiKey: GLOBAL_KEY },
          project: { provider: "serper", apiKey: PROJECT_KEY },
        },
        "environment",
      ],
      [
        "the global file beats the project file",
        {},
        {
          global: { provider: "serper", apiKey: GLOBAL_KEY },
          project: { provider: "serper", apiKey: PROJECT_KEY },
        },
        "global-file",
      ],
      [
        "a project file supplies a key the global file lacks",
        {},
        { project: { provider: "serper", apiKey: PROJECT_KEY } },
        "project-file",
      ],
    ];
  for (const [name, environment, files, expected] of cases) {
    it(`reports the source web_search uses: ${name}`, async () => {
      const m = await machine(environment);
      if (files.global) await m.writeGlobal(files.global);
      if (files.project) await m.writeProject(files.project);
      const slot = await adapter.state(m.ctx, "serper");
      expect(slot.state.effective).toBe(expected);
      expect(slot.state.sources.filter((source) => source.active)).toHaveLength(1);
      expect(JSON.stringify(slot)).not.toContain(GLOBAL_KEY);
      const sent = await m.sent();
      const byName = {
        environment: ENV_KEY,
        "global-file": GLOBAL_KEY,
        "project-file": PROJECT_KEY,
      }[expected];
      expect(sent).toBe(byName);
    });
  }

  it("reports not configured when no source supplies a key", async () => {
    const m = await machine();
    const slot = await adapter.state(m.ctx, "serper");
    expect(slot.state.configured).toBe(false);
    expect(await m.sent()).toBeUndefined();
  });

  it("writes only the key and keeps every other field, then removes only the key", async () => {
    const m = await machine();
    await m.writeGlobal({ provider: "serper", maxResults: 7, futureField: { keep: true } });
    const before = await adapter.state(m.ctx, "serper");
    const done = await adapter.commit(m.ctx, {
      credentialId: "serper",
      values: { key: GLOBAL_KEY },
      expectedRevision: before.revision,
    });
    expect(done).toEqual({ replaced: false, validation: { result: "unverified" } });
    expect(JSON.parse(await readFile(path.join(m.agentDir, "websearch.json"), "utf8"))).toEqual({
      provider: "serper",
      maxResults: 7,
      futureField: { keep: true },
      apiKey: GLOBAL_KEY,
    });
    expect(await m.sent()).toBe(GLOBAL_KEY);
    const after = await adapter.state(m.ctx, "serper");
    const removed = await adapter.remove(m.ctx, {
      credentialId: "serper",
      expectedRevision: after.revision,
    });
    expect(removed.effects).toEqual({ stillConfigured: false, remainingSources: [] });
    expect(JSON.parse(await readFile(path.join(m.agentDir, "websearch.json"), "utf8"))).toEqual({
      provider: "serper",
      maxResults: 7,
      futureField: { keep: true },
    });
  });

  it("refuses a file shape it cannot extend and leaves it byte for byte alone", async () => {
    const m = await machine();
    await m.writeGlobal({ provider: "brave", apiKey: "FAKE-brave-key-00000000" });
    const before = await readFile(path.join(m.agentDir, "websearch.json"), "utf8");
    const slot = await adapter.state(m.ctx, "serper");
    await expect(
      adapter.commit(m.ctx, {
        credentialId: "serper",
        values: { key: GLOBAL_KEY },
        expectedRevision: slot.revision,
      }),
    ).rejects.toMatchObject({ code: "STORE_INVALID" });
    expect(await readFile(path.join(m.agentDir, "websearch.json"), "utf8")).toBe(before);
  });

  it("never lets a Catbox hash alone create a file the loader rejects", async () => {
    const m = await machine();
    const slot = await adapter.state(m.ctx, "catbox");
    await adapter.commit(m.ctx, {
      credentialId: "catbox",
      values: { userhash: "abc123def456" },
      expectedRevision: slot.revision,
    });
    const loaded = await loadWebsearchConfig({
      cwd: m.ctx.projectRoot ?? "",
      agentDirectory: m.agentDir,
      env: {},
    });
    expect(loaded.ok).toBe(true);
    expect(loaded.ok && loaded.config.catboxUserhash).toBe("abc123def456");
  });
});
