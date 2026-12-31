import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { AgentDataError } from "#agent-data/errors.ts";
import { CATALOG_RECORD, MEMORY_NAME, checkMemoryName, invalid } from "#agent-data/identifiers.ts";
import { type RecordRules, validateRecord } from "#agent-data/memory/record.ts";
import type {
  MemoryProvider,
  MemoryRecord,
  MemoryRef,
  MemoryWrite,
  Receipt,
} from "#agent-data/providers.ts";
import type { CircusFailure, RunHc } from "./client.ts";

/** A record as `hc memory export` gives it. */
interface Exported {
  readonly id: string;
  readonly version: number;
  readonly catalog: string;
  readonly name: string;
  readonly summary: string;
  readonly kind: string;
  readonly date: string;
  readonly text: string;
  /** The chat that stored it first, unless this chat cannot read that one. */
  readonly from: { readonly agent: string; readonly session: string } | null;
}

interface Export {
  readonly catalogs: readonly { readonly name: string; readonly description: string }[];
  readonly records: readonly Exported[];
}

interface Catalog {
  readonly name: string;
  readonly description: string;
  /** By the name in the address. */
  readonly records: Map<string, Exported>;
}

export const CIRCUS_RULES: RecordRules = {
  kinds: ["fact", "reading", "interpretation", "episode", "decision", "lesson"],
  needsSession: false,
  form: `---
kind: fact (such as the user's own statement), reading (what a book or an article says), interpretation (how somebody understands the facts), episode (a past event), decision or lesson
summary: one line with the people, places, names and dates in it; a record is found by its summary
date: YYYY-MM-DD, when it was said
---
Text. [[catalog/name]] is a link to a record`,
};

/** The records come all at once, and reading a catalog asks for each of them. */
const FRESH_MS = 1000;

const hash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);
const catalogText = (summary: string): string => `---\n${yaml({ kind: "catalog", summary })}---\n`;
const yaml = (fields: Readonly<Record<string, string | undefined>>): string =>
  stringify(fields, { lineWidth: 0 });

/** Circus permits any name, and an address only small Latin letters, digits and hyphens. */
function catalogAddress(name: string, taken: { has(address: string): boolean }): string {
  const simple = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "");
  return MEMORY_NAME.test(simple) && !taken.has(simple) ? simple : `catalog-${hash(name)}`;
}

function textOf({ kind, summary, date, from, text }: Exported): string {
  const session = from ? { source_session: from.session } : {};
  return `---\n${yaml({ kind, summary, date, ...session })}---\n\n${text}`;
}

/** What Circus keeps of a record text. Tags have no field there, so they become its last line. */
function contentOf(text: string): Pick<Exported, "kind" | "summary" | "date" | "text"> {
  const { kind, summary, date = "", tags, body } = validateRecord(text, false, CIRCUS_RULES);
  const own = body.replace(/^(?:\r?\n)+/u, "");
  const line = tags.length > 0 ? `Tags: ${tags.join(", ")}\n` : "";
  return { kind, summary, date, text: line && own ? `${own.trimEnd()}\n\n${line}` : own + line };
}

/** The version of Circus, in the form of the other providers. */
const versionOf = ({ id, version }: Pick<Exported, "id" | "version">): string =>
  hash(`${id}:${version}`);

const missing = (ref: MemoryRef): AgentDataError =>
  new AgentDataError(
    "AGENT_DATA_RECORD_NOT_FOUND",
    `Circus has no memory record ${ref.catalog}/${ref.name}.`,
  );
const changed = (): AgentDataError =>
  new AgentDataError("AGENT_DATA_CONFLICT", "The memory record changed.");

/**
 * The personal memory of the user in Circus. Circus checks that this chat may use it, keeps the old
 * versions and shows each change in the chat.
 */
export class CircusMemoryProvider implements MemoryProvider {
  readonly rules = CIRCUS_RULES;
  private readonly run: RunHc;
  private readonly newCatalogs: string;
  private all:
    | { readonly until: number; readonly catalogs: Promise<Map<string, Catalog>> }
    | undefined;

  /**
   * `newCatalogs`: a file with the descriptions of catalogs without records. Circus makes a catalog with
   * its first record, but an agent writes the description first, and often from another process.
   */
  constructor(run: RunHc, newCatalogs: string) {
    this.run = run;
    this.newCatalogs = newCatalogs;
  }

  private async ask<T>(args: readonly string[], effect: "not-applied" | "unknown"): Promise<T> {
    try {
      return (await this.run(args)) as T;
    } catch (error) {
      const { message, refusal } = error as CircusFailure;
      const done = refusal === undefined ? effect : "not-applied";
      throw new AgentDataError("AGENT_DATA_REQUEST_FAILED", message, done, refusal);
    }
  }

  private catalogs(isFresh = false): Promise<Map<string, Catalog>> {
    if (isFresh || !this.all || Date.now() > this.all.until) {
      const catalogs = this.load();
      this.all = { until: Date.now() + FRESH_MS, catalogs };
      catalogs.catch(() => (this.all = undefined));
    }
    return this.all.catalogs;
  }

  private async load(): Promise<Map<string, Catalog>> {
    const found = await this.ask<Export>(["memory", "export", "--personal"], "not-applied");
    const catalogs = new Map<string, Catalog>();
    const byName = new Map<string, Catalog>();
    const simple = ({ name }: { readonly name: string }): boolean => MEMORY_NAME.test(name);
    for (const about of [...found.catalogs].sort((a, b) => Number(simple(b)) - Number(simple(a)))) {
      const catalog = { ...about, records: new Map<string, Exported>() };
      catalogs.set(simple(about) ? about.name : catalogAddress(about.name, catalogs), catalog);
      byName.set(about.name, catalog);
    }
    for (const record of found.records) {
      // A name such as m12 could be the number of another record.
      const isAddress = simple(record) && !/^m\d+$/u.test(record.name);
      byName.get(record.catalog)?.records.set(isAddress ? record.name : record.id, record);
    }
    for (const [name, description] of Object.entries(await this.readNew())) {
      if (!catalogs.has(name)) catalogs.set(name, { name, description, records: new Map() });
    }
    return catalogs;
  }

  private async readNew(): Promise<Record<string, string>> {
    try {
      return JSON.parse(await readFile(this.newCatalogs, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  }

  /** Without a description, the catalog is not new any more. */
  private async keepNew(catalog: string, description?: string): Promise<void> {
    const { [catalog]: old, ...others } = await this.readNew();
    if (old === description) return;
    const all = description === undefined ? others : { ...others, [catalog]: description };
    await mkdir(path.dirname(this.newCatalogs), { recursive: true });
    const file = `${this.newCatalogs}.${process.pid}`;
    await writeFile(file, JSON.stringify(all), { mode: 0o600 });
    await rename(file, this.newCatalogs);
  }

  async listCatalogs(): Promise<readonly string[]> {
    return [...(await this.catalogs()).keys()].sort();
  }

  async listRecords(catalog?: string): Promise<readonly MemoryRef[]> {
    if (catalog === undefined) return [];
    checkMemoryName(catalog);
    const names = [...((await this.catalogs()).get(catalog)?.records.keys() ?? [])];
    return names.sort().map((name) => ({ catalog, name }));
  }

  private async find(
    ref: MemoryRef,
    isFresh = false,
  ): Promise<{ readonly catalog: Catalog | undefined; readonly record: Exported | undefined }> {
    if (ref.name !== CATALOG_RECORD) checkMemoryName(ref.name);
    if (ref.catalog === undefined) return { catalog: undefined, record: undefined };
    checkMemoryName(ref.catalog);
    const catalog = (await this.catalogs(isFresh)).get(ref.catalog);
    return { catalog, record: catalog?.records.get(ref.name) };
  }

  async read(ref: MemoryRef): Promise<MemoryRecord> {
    const { catalog, record } = await this.find(ref);
    if (catalog && ref.name === CATALOG_RECORD) {
      return { ref, text: catalogText(catalog.description), version: hash(catalog.description) };
    }
    if (!record) throw missing(ref);
    return { ref, text: textOf(record), version: versionOf(record) };
  }

  async write(
    ref: MemoryRef,
    text: string,
    { expectedVersion }: { readonly expectedVersion: string | null },
  ): Promise<Receipt & MemoryWrite> {
    const { catalog, record } = await this.find(ref, true);
    if (ref.catalog === undefined) {
      throw new AgentDataError(
        "AGENT_DATA_INVALID_ARGUMENT",
        "A record needs a catalog.",
        "not-applied",
        "Circus keeps each record in a catalog, such as memory://<catalog>/<name>.",
      );
    }
    if (ref.name === CATALOG_RECORD)
      return this.describe(ref.catalog, catalog, text, expectedVersion);
    if (!catalog) {
      throw new AgentDataError("AGENT_DATA_PARENT_MISSING", `There is no catalog ${ref.catalog}.`);
    }
    if ((record ? versionOf(record) : null) !== expectedVersion) {
      throw record ? changed() : missing(ref);
    }
    const content = contentOf(text);
    if (
      record &&
      (["kind", "summary", "date", "text"] as const).every((key) => record[key] === content[key])
    ) {
      return { status: "unchanged", version: versionOf(record) };
    }
    const folder = await mkdtemp(path.join(tmpdir(), "circus-memory-"));
    try {
      const file = path.join(folder, "text.md");
      await writeFile(file, content.text, { mode: 0o600 });
      const { kind, summary, date } = content;
      const fields = [`--kind=${kind}`, `--summary=${summary}`, `--date=${date}`, `--file=${file}`];
      const saved = await this.change(
        record
          ? ["memory", "edit", record.id, `--version=${record.version}`, ...fields]
          : [
              ...["memory", "add", ref.name, "--personal", `--catalog=${catalog.name}`],
              ...[`--about=${catalog.description}`, ...fields],
            ],
        ref,
        record,
      );
      if (!record) await this.keepNew(ref.catalog);
      return { status: record ? "updated" : "created", version: versionOf(saved) };
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  /** Runs a change of this record. Another chat can change it at the same moment, and Circus then refuses. */
  private async change(
    args: readonly string[],
    ref: MemoryRef,
    before: Exported | undefined,
  ): Promise<Pick<Exported, "id" | "version">> {
    try {
      return await this.ask(args, "unknown");
    } catch (error) {
      if (!(error instanceof AgentDataError) || error.effect !== "not-applied") throw error;
      const { record: now } = await this.find(ref, true);
      throw now?.version === before?.version ? error : before && !now ? missing(ref) : changed();
    } finally {
      this.all = undefined;
    }
  }

  private async describe(
    address: string,
    catalog: Catalog | undefined,
    text: string,
    expectedVersion: string | null,
  ): Promise<MemoryWrite> {
    const { summary } = validateRecord(text, true, CIRCUS_RULES);
    if ((catalog ? hash(catalog.description) : null) !== expectedVersion) {
      throw catalog ? changed() : missing({ catalog: address, name: CATALOG_RECORD });
    }
    const version = hash(summary);
    if (catalog?.description === summary) return { status: "unchanged", version };
    if (catalog && catalog.records.size > 0) {
      await this.ask(
        ["memory", "catalog", catalog.name, "--personal", `--about=${summary}`],
        "unknown",
      );
    } else await this.keepNew(address, summary);
    this.all = undefined;
    return { status: catalog ? "updated" : "created", version };
  }

  async remove(
    ref: MemoryRef,
    { expectedVersion }: { readonly expectedVersion?: string } = {},
  ): Promise<Receipt> {
    const { catalog, record } = await this.find(ref, true);
    const isCatalog = ref.name === CATALOG_RECORD;
    if (!catalog || ref.catalog === undefined || (!isCatalog && !record)) throw missing(ref);
    const version = record ? versionOf(record) : hash(catalog.description);
    if (expectedVersion !== undefined && version !== expectedVersion) throw changed();
    if (record) {
      await this.change(
        ["memory", "delete", record.id, `--version=${record.version}`],
        ref,
        record,
      );
      await this.keepEmptied(ref.catalog, catalog);
      return {};
    }
    if (catalog.records.size > 0) {
      throw new AgentDataError("AGENT_DATA_NOT_EMPTY", `Catalog ${ref.catalog} still has records.`);
    }
    await this.keepNew(ref.catalog);
    this.all = undefined;
    return {};
  }

  /** Circus hides a catalog with its last record, but here an agent deletes the catalog itself. */
  private async keepEmptied(address: string, { description, records }: Catalog): Promise<void> {
    if (records.size === 1) await this.keepNew(address, description);
  }

  async move(from: MemoryRef, to: MemoryRef): Promise<Receipt> {
    if (from.name === CATALOG_RECORD || to.name === CATALOG_RECORD) {
      throw invalid("A catalog description cannot move.");
    }
    const { catalog: old, record } = await this.find(from, true);
    const { catalog, record: twin } = await this.find(to);
    if (!old || !record || from.catalog === undefined) throw missing(from);
    if (from.catalog === to.catalog && from.name === to.name) return {};
    if (twin) {
      throw new AgentDataError("AGENT_DATA_ALREADY_EXISTS", `${twin.id} has this name already.`);
    }
    if (!catalog || to.catalog === undefined) {
      throw new AgentDataError("AGENT_DATA_PARENT_MISSING", `There is no catalog ${to.catalog}.`);
    }
    const place = [
      `--name=${to.name}`,
      `--catalog=${catalog.name}`,
      `--about=${catalog.description}`,
    ];
    await this.change(
      ["memory", "edit", record.id, `--version=${record.version}`, ...place],
      from,
      record,
    );
    if (catalog.records.size === 0) await this.keepNew(to.catalog);
    if (from.catalog !== to.catalog) await this.keepEmptied(from.catalog, old);
    return {};
  }
}
