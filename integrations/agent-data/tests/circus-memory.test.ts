import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CircusFailure, type RunHc } from "#agent-data/circus/client.ts";
import { CircusMemoryProvider } from "#agent-data/circus/memory.ts";
import { MemoryDomain } from "#agent-data/memory/domain.ts";
import { temporaryFolder } from "#agent-data-tests/support.ts";

interface Stored {
  id: string;
  version: number;
  catalog: string;
  name: string;
  summary: string;
  kind: string;
  date: string;
  text: string;
  from: { agent: string; session: string } | null;
}

/** The memory of Circus as `circus memory` shows it. */
class FakeCircus {
  records: Stored[] = [];
  readonly catalogs = new Map<string, string>();
  refusal: string | undefined;
  private changes = 0;

  put(record: Partial<Stored>): Stored {
    const stored: Stored = {
      ...{ id: `m${this.records.length + 1}`, version: (this.changes += 1), catalog: "toys" },
      ...{ name: "kite", summary: "Where the kite is", kind: "fact", date: "2026-01-02" },
      ...{ text: "In the box\n", from: { agent: "pi", session: "before" } },
      ...record,
    };
    this.records.push(stored);
    if (!this.catalogs.has(stored.catalog)) this.catalogs.set(stored.catalog, "All toys");
    return stored;
  }

  readonly run: RunHc = async (args) => {
    const [, command, ...rest] = args;
    if (this.refusal) throw new CircusFailure("refused", false, this.refusal);
    const options: Record<string, string | undefined> = Object.fromEntries(
      rest
        .filter((arg) => arg.startsWith("--"))
        .map((arg) => {
          const [name = "", ...value] = arg.slice(2).split("=");
          return [name, value.join("=")];
        }),
    );
    const { file, about, version, ...fields } = options;
    // Without a part, Circus takes the project of the chat.
    if ("personal" in options) throw new Error("The memory of the project is the only one");
    const text = file === undefined ? {} : { text: await readFile(file, "utf8") };
    if (command === "export") {
      const filled = [...this.catalogs].filter(([name]) =>
        this.records.some(({ catalog }) => catalog === name),
      );
      const catalogs = filled.map(([name, description]) => ({ name, description }));
      return structuredClone({ catalogs, records: this.records });
    }
    if (command === "add") {
      if (fields.catalog && about) this.catalogs.set(fields.catalog, about);
      return this.put({
        name: rest[0],
        from: { agent: "pi", session: "now" },
        ...(fields as Partial<Stored>),
        ...text,
      });
    }
    if (command === "catalog") {
      this.catalogs.set(rest[0], about ?? "");
      return {};
    }
    const record = this.records.find(({ id }) => id === rest[0]);
    if (!record || String(record.version) !== version)
      throw new CircusFailure("stale", false, "It changed after you read it");
    if (command === "delete") this.records = this.records.filter((other) => other !== record);
    return Object.assign(record, fields, text, { version: (this.changes += 1) });
  };
}

const text = (fields: string, body = "In the box\n"): string =>
  `---\nkind: fact\nsummary: Where the kite is\ndate: 2026-01-02\n${fields}---\n\n${body}`;
const about = "---\nkind: catalog\nsummary: All toys\n---\n";

describe("memory:// on the memory of Circus", () => {
  let circus: FakeCircus;
  let folder: string;
  let dispose: () => Promise<void>;
  const open = (): MemoryDomain =>
    new MemoryDomain(
      new CircusMemoryProvider(circus.run, path.join(folder, "new", "catalogs.json")),
    );
  beforeEach(async () => {
    circus = new FakeCircus();
    ({ folder, dispose } = await temporaryFolder("circus-memory"));
  });
  afterEach(() => dispose());

  it("shows the records with their source, and those with other names by their numbers", async () => {
    circus.put({ kind: "interpretation" });
    circus.put({ name: "Синий мяч", summary: 'A "ball": blue' });
    circus.put({ catalog: "Two Words", name: "m1" });
    const domain = open();
    expect((await domain.read("memory://toys/kite")).text).toBe(
      text("source_session: before\n").replace("fact", "interpretation"),
    );
    expect((await domain.read("memory://toys/m2")).text).toContain("blue");
    expect((await domain.read("memory://two-words/m3")).text).toContain("In the box");
    const { text: list } = await domain.read("memory://toys");
    expect(list).toContain("memory://toys/kite · interpretation");
    expect(list).toContain('memory://toys/m2 · fact · A "ball": blue');
    expect(await domain.search("blue")).toHaveLength(1);
  });

  it("makes a catalog with its first record, also from another process", async () => {
    const catalog = "memory://toys/_catalog";
    await expect(open().write("memory://toys/kite", text(""))).rejects.toMatchObject({
      code: "MEMORY_CATALOG_MISSING",
    });
    await open().write(catalog, about);
    expect((await open().read(catalog)).text).toBe(about);
    expect(await open().write("memory://toys/kite", text(""))).toMatchObject({ created: true });
    expect(circus.catalogs.get("toys")).toBe("All toys");

    const domain = open();
    await expect(domain.remove(catalog)).rejects.toMatchObject({
      code: "MEMORY_CATALOG_NOT_EMPTY",
    });
    await domain.remove("memory://toys/kite");
    expect((await domain.read("memory://toys")).text).toContain("All toys");
    await domain.remove("memory://toys");
    await expect(open().read(catalog)).rejects.toMatchObject({ code: "MEMORY_NOT_FOUND" });
  });

  it("changes a record, and keeps its source and its tags in the text", async () => {
    const stored = circus.put({});
    const domain = open();
    const { text: old, version = "" } = await domain.read("memory://toys/kite");
    expect(version).toMatch(/^[0-9a-f]{12}$/u);
    const saved = await domain.edit(
      "memory://toys/kite",
      old.replace("box", "bag").replace("source_session: before", "tags: [toys, wind]"),
      version,
    );
    expect(stored).toMatchObject({ text: "In the bag\n\nTags: toys, wind\n" });
    expect(stored.from?.session).toBe("before");
    expect((await domain.read("memory://toys/kite")).version).toBe(saved.version);
  });

  it("moves a record and refuses a name that another one has", async () => {
    circus.put({});
    circus.put({ name: "ball" });
    circus.put({ catalog: "garden", name: "rake" });
    const domain = open();
    await expect(domain.move("memory://toys/kite", "memory://toys/ball")).rejects.toMatchObject({
      code: "MEMORY_TARGET_EXISTS",
    });
    await domain.move("memory://toys/kite", "memory://garden/kite");
    expect(circus.records[0]).toMatchObject({ id: "m1", catalog: "garden", name: "kite" });
  });

  it("does not write over the change of another chat", async () => {
    const stored = circus.put({});
    const domain = open();
    const { text: old, version = "" } = await domain.read("memory://toys/kite");
    stored.version += 100;
    await expect(
      domain.edit("memory://toys/kite", old.replace("box", "bag"), version),
    ).rejects.toMatchObject({ code: "MEMORY_CONFLICT" });
    expect(stored.text).toBe("In the box\n");
  });

  it("tells why Circus refused", async () => {
    circus.refusal = "This memory is closed to you";
    await expect(open().read("memory://")).rejects.toMatchObject({ advice: circus.refusal });
  });
});
