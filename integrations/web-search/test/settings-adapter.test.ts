import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadWebsearchConfig } from "#src/config.ts";
import { adapter } from "#src/settings-adapter.mjs";

class TestError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** The host's JsonStore without the lock: read, update with unknown keys kept. */
class TestStore {
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
  }
  async read(): Promise<{ exists: boolean; object: Record<string, unknown> }> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch {
      return { exists: false, object: {} };
    }
    try {
      return { exists: true, object: JSON.parse(text) as Record<string, unknown> };
    } catch {
      throw new TestError("STORE_INVALID", "not json");
    }
  }
  async update(
    expected: string | undefined,
    mutate: (object: Record<string, unknown>) => void,
  ): Promise<{ revision: string }> {
    // The adapter compares its own revision inside the update, so the host's whole-file check stays off.
    if (expected !== undefined)
      throw new Error("the adapter must not ask for a whole-file revision");
    const next = structuredClone((await this.read()).object);
    mutate(next);
    await writeFile(this.file + ".tmp", JSON.stringify(next, null, 2) + "\n");
    await rename(this.file + ".tmp", this.file);
    return { revision: "file" };
  }
}

let root: string;
let agentDir: string;
let projectRoot: string;
const file = () => path.join(agentDir, "websearch.json");
const ctx = () => ({ agentDir, projectRoot, JsonStore: TestStore, SettingsError: TestError });
const saved = () => JSON.parse(readFileSync(file(), "utf8")) as Record<string, unknown>;
const read = () => adapter.read(ctx());
const set = (value: number, expectedRevision: string) =>
  adapter.set(ctx(), { value, expectedRevision });
const reset = (expectedRevision: string) => adapter.reset(ctx(), { expectedRevision });
/** What the web_search tool resolves for the project, the way `index.ts` loads it on every call. */
const effective = async () => {
  const loaded = await loadWebsearchConfig({ cwd: projectRoot, agentDirectory: agentDir, env: {} });
  if (!loaded.ok) throw new Error(loaded.message);
  return loaded.config.maxResults;
};
const loadFailure = async () => {
  const loaded = await loadWebsearchConfig({ cwd: projectRoot, agentDirectory: agentDir, env: {} });
  return loaded.ok ? undefined : loaded.message;
};
const maxResultsRow = () => {
  const [row] = adapter.schema(ctx()).sections.flatMap((section) => section.rows);
  if (!row) throw new Error("the schema has no row");
  return row;
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "web-search-settings-"));
  agentDir = path.join(root, "agent");
  projectRoot = path.join(root, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(path.join(projectRoot, ".pi"), { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Web Search settings adapter", () => {
  it("offers only the value the tool reads, in the global scope", () => {
    const schema = adapter.schema(ctx());
    expect(schema.extension.id).toBe("pi-web-search");
    expect(schema.scopes).toEqual(["global"]);
    expect(schema.sections.flatMap((section) => section.rows.map((row) => row.id))).toEqual([
      "maxResults",
    ]);
    expect(maxResultsRow()).toMatchObject({
      type: "number",
      min: 1,
      max: 20,
      default: 10,
      reload: "live",
    });
  });

  it("the default and the range are the ones the extension applies", async () => {
    expect(await effective()).toBe(10);
    expect((await read()).values.maxResults).toEqual({
      value: 10,
      origin: "default",
      overridden: false,
    });
    const row = maxResultsRow();
    for (const value of [row.min, row.max]) {
      writeFileSync(file(), JSON.stringify({ providers: [], maxResults: value }));
      expect(await effective()).toBe(value);
    }
    for (const value of [row.min - 1, row.max + 1, 2.5]) {
      writeFileSync(file(), JSON.stringify({ providers: [], maxResults: value }));
      expect(await loadFailure()).toMatch(/maxResults/u);
    }
  });

  it("creates a file the tool accepts, and a reset leaves the tool working", async () => {
    const first = await read();
    const written = await set(5, first.revision);
    // `{ maxResults }` alone is "No provider configuration found" to the tool: the file starts with a provider list.
    expect(saved()).toEqual({ providers: [], maxResults: 5 });
    expect(await effective()).toBe(5);
    expect((await read()).values.maxResults).toEqual({
      value: 5,
      origin: "global",
      overridden: true,
    });
    await reset(written.revision);
    expect(saved()).toEqual({ providers: [] });
    expect(await effective()).toBe(10);
    expect(await loadFailure()).toBeUndefined();
  });

  it("keeps every other key of the file, including a Serper entry and its key", async () => {
    const original = {
      provider: "serper",
      apiKey: "sk-test-not-real",
      catboxUserhash: "hash",
      sourceTimeoutMs: 30000,
    };
    writeFileSync(file(), JSON.stringify(original));
    const first = await read();
    const written = await set(7, first.revision);
    expect(saved()).toEqual({ ...original, maxResults: 7 });
    expect(await effective()).toBe(7);
    await adapter.resetSection(ctx(), { expectedRevision: written.revision });
    expect(saved()).toEqual(original);
  });

  it("shows what the tool uses when the file has no value: the provider limits count", async () => {
    writeFileSync(file(), JSON.stringify({ providers: [{ provider: "serper", maxResults: 15 }] }));
    expect(await effective()).toBe(15);
    expect((await read()).values.maxResults).toEqual({
      value: 15,
      origin: "default",
      overridden: false,
    });
  });

  it("a reset with nothing saved does not create or change a file", async () => {
    const first = await read();
    await reset(first.revision);
    expect(() => readFileSync(file())).toThrow(/ENOENT/u);
    writeFileSync(file(), JSON.stringify({ provider: "serper" }));
    const before = readFileSync(file(), "utf8");
    const second = await read();
    await reset(second.revision);
    expect(readFileSync(file(), "utf8")).toBe(before);
  });

  it("refuses a stale revision, and a file whose provider list is not a list", async () => {
    const first = await read();
    await set(3, first.revision);
    const before = readFileSync(file(), "utf8");
    await expect(set(4, first.revision)).rejects.toMatchObject({ code: "STALE_REVISION" });
    await expect(reset(first.revision)).rejects.toMatchObject({ code: "STALE_REVISION" });
    expect(readFileSync(file(), "utf8")).toBe(before);
    writeFileSync(file(), JSON.stringify({ providers: "serper" }));
    const { revision } = await read();
    await expect(set(4, revision)).rejects.toMatchObject({ code: "STORE_INVALID" });
    writeFileSync(file(), "{ nope");
    await expect(read()).rejects.toMatchObject({ code: "STORE_INVALID" });
  });

  it("another adapter's change to the file is not a conflict", async () => {
    writeFileSync(file(), JSON.stringify({ provider: "serper", maxResults: 6 }));
    const first = await read();
    writeFileSync(
      file(),
      JSON.stringify({ provider: "serper", maxResults: 6, apiKey: "sk-test-not-real" }),
    );
    await set(8, first.revision);
    expect(saved()).toEqual({ provider: "serper", maxResults: 8, apiKey: "sk-test-not-real" });
  });

  it("says that a project's own file replaces the global one", () => {
    expect(adapter.schema(ctx()).extension.description).not.toContain(".pi/websearch.json");
    writeFileSync(
      path.join(projectRoot, ".pi", "websearch.json"),
      JSON.stringify({ provider: "serper" }),
    );
    expect(adapter.schema(ctx()).extension.description).toContain(".pi/websearch.json");
  });
});
