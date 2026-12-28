import { addressLines, wordsOf } from "pi-agent-ide/api/address-lines";
import { containsWords } from "#agent-data/words.ts";
import { AgentDataError } from "#agent-data/errors.ts";
import type { MemoryProvider, MemoryRef } from "#agent-data/providers.ts";
import { SCHEME, CATALOG_NAME, MemoryError, addressOf, parseAddress } from "./address.ts";
import { RECORD_FORM, RecordError, validateRecord } from "./record.ts";

/** What an address points at. */
export type Target =
  | { readonly kind: "store"; readonly source: string }
  | { readonly kind: "catalog"; readonly catalog: string; readonly source: string }
  | {
      readonly kind: "texts";
      readonly catalog?: string;
      readonly query: string;
      readonly source: string;
    }
  | {
      readonly kind: "record";
      readonly ref: MemoryRef;
      /** The store-relative file path, such as `toys/ball.md`. */
      readonly relativePath: string;
      readonly isCatalog: boolean;
      readonly source: string;
    };

export type RecordTarget = Extract<Target, { readonly kind: "record" }>;

export interface MemoryReadResult {
  readonly target: Target;
  readonly text: string;
  /** Set for records only. */
  readonly version?: string;
}

export interface MemorySaved {
  readonly source: string;
  readonly created?: boolean;
  readonly unchanged?: boolean;
  readonly version?: string;
  readonly commit?: string;
  readonly from?: string;
}

export interface SearchMatch {
  readonly source: string;
  readonly lineNumber: number;
  readonly startColumn: number;
  readonly endColumn: number;
  readonly matchedText: string;
  readonly lineText: string;
}

export interface SearchOptions {
  readonly caseSensitive?: boolean;
  readonly wholeWord?: boolean;
  readonly limit?: number;
}

function summaryOf(text: string, catalog: boolean): string {
  try {
    const { kind, summary } = validateRecord(text, catalog);
    return `${kind} · ${summary}`;
  } catch (error) {
    return `invalid: ${error instanceof RecordError ? error.code : "MEMORY_RECORD_INVALID"}`;
  }
}

function pathOf(ref: MemoryRef): string {
  return ref.catalog === undefined ? `${ref.name}.md` : `${ref.catalog}/${ref.name}.md`;
}

/** Turn a provider failure into the memory code the agent sees. */
function mapFailure(error: unknown, source: string, operation: "write" | "move"): unknown {
  if (!(error instanceof AgentDataError)) return error;
  const make = (code: string, message: string): MemoryError =>
    new MemoryError(code, source, message, error.effect);
  const exists =
    operation === "move"
      ? make(
          "MEMORY_TARGET_EXISTS",
          `${source} already exists. Choose another name or delete it first.`,
        )
      : make(
          "MEMORY_NAME_TAKEN",
          `${source} clashes with a catalog or a root record of the same name.`,
        );
  const failures: Partial<Record<AgentDataError["code"], MemoryError>> = {
    AGENT_DATA_RECORD_NOT_FOUND: make(
      "MEMORY_NOT_FOUND",
      `${source} does not exist. Read memory:// for the catalogs.`,
    ),
    AGENT_DATA_CONFLICT: make(
      "MEMORY_CONFLICT",
      `${source} changed since you read it. Read it again and redo the edit.`,
    ),
    AGENT_DATA_ALREADY_EXISTS: exists,
    AGENT_DATA_PARENT_MISSING: make(
      "MEMORY_CATALOG_MISSING",
      "Create the catalog description at memory://<catalog>/_catalog first; it says what questions the catalog answers.",
    ),
    AGENT_DATA_NOT_EMPTY: make(
      "MEMORY_CATALOG_NOT_EMPTY",
      "Move or delete the records of the catalog before its description.",
    ),
    AGENT_DATA_COMMIT_FAILED: make(
      "MEMORY_COMMIT_FAILED",
      "Git could not commit the change; nothing was saved. Try again; if it fails again, tell the user.",
    ),
    AGENT_DATA_LOCK_TIMEOUT: make(
      "MEMORY_BUSY",
      "Another process is saving to the store. Try again; if it fails again, tell the user.",
    ),
    AGENT_DATA_INVALID_ARGUMENT: make(
      "MEMORY_ADDRESS_INVALID",
      `${source} is not a valid memory address.`,
    ),
  };
  return (
    failures[error.code] ?? make("MEMORY_FAILED", "The store could not complete the operation.")
  );
}

async function guarded<T>(
  source: string,
  operation: "write" | "move",
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw mapFailure(error, source, operation);
  }
}

/**
 * The memory domain over a `MemoryProvider`: `memory://` addresses, the record rules (front
 * matter, kinds, summaries), the whole-write-needs-a-read rule and search. The provider stores
 * the text, checks placement and commits.
 */
export class MemoryDomain {
  private readonly provider: MemoryProvider;
  /** The version each record had when this session read it, by store-relative path. */
  private readonly observed = new Map<string, string>();

  constructor(provider: MemoryProvider) {
    this.provider = provider;
  }

  /** Resolve an address against the store: store, catalog view or a record. */
  async target(source: string): Promise<Target> {
    const address = parseAddress(source);
    if (address.kind === "store") return { kind: "store", source: SCHEME };
    if (address.kind === "texts") return { ...address, source };
    if (address.kind === "catalog") {
      return { kind: "catalog", catalog: address.catalog, source: SCHEME + address.catalog };
    }
    if (address.kind === "name") {
      if ((await this.catalogNames()).includes(address.name)) {
        return { kind: "catalog", catalog: address.name, source: SCHEME + address.name };
      }
      return this.recordTarget({ name: address.name });
    }
    if (address.kind === "catalog-record") {
      return this.recordTarget({ catalog: address.catalog, name: CATALOG_NAME });
    }
    return this.recordTarget({ catalog: address.catalog, name: address.name });
  }

  private recordTarget(ref: MemoryRef): RecordTarget {
    const relativePath = pathOf(ref);
    return {
      kind: "record",
      ref,
      relativePath,
      isCatalog: ref.name === CATALOG_NAME,
      source: addressOf(relativePath),
    };
  }

  private async catalogNames(): Promise<readonly string[]> {
    return this.provider.listCatalogs();
  }

  private async recordAt(source: string): Promise<RecordTarget> {
    const target = await this.target(source);
    if (target.kind !== "record") {
      throw new MemoryError(
        "MEMORY_NOT_A_RECORD",
        target.source,
        target.kind !== "catalog"
          ? "memory:// is the store index. Address a record such as memory://<catalog>/<name>."
          : `${target.source} lists a catalog. Edit its description at ${target.source}/_catalog or address a record in it.`,
      );
    }
    return target;
  }

  /** The stored text and version of a record, or undefined when it does not exist. */
  private async current(
    ref: MemoryRef,
  ): Promise<{ readonly text: string; readonly version: string } | undefined> {
    try {
      const { text, version } = await this.provider.read(ref);
      return { text, version };
    } catch (error) {
      if (error instanceof AgentDataError && error.code === "AGENT_DATA_RECORD_NOT_FOUND") {
        return undefined;
      }
      throw error;
    }
  }

  /** Read an address. Record reads return their text and version; `observe` lets a whole write replace it. */
  async read(
    source: string,
    options: { readonly observe?: boolean } = {},
  ): Promise<MemoryReadResult> {
    const target = await this.target(source);
    if (target.kind === "store") return { target, text: await this.indexText() };
    if (target.kind === "texts") return { target, text: await this.texts(target) };
    if (target.kind === "catalog") return { target, text: await this.catalogText(target.catalog) };
    const current = await this.current(target.ref);
    if (!current) {
      throw new MemoryError(
        "MEMORY_NOT_FOUND",
        target.source,
        `${target.source} does not exist. Read memory:// for the catalogs.`,
      );
    }
    if (options.observe) this.observed.set(target.relativePath, current.version);
    return { target, text: current.text, version: current.version };
  }

  /** The complete records with all words of the query. Each line starts with its address. */
  private async texts(target: Extract<Target, { readonly kind: "texts" }>): Promise<string> {
    const { catalog, source } = target;
    if (catalog !== undefined && !(await this.catalogNames()).includes(catalog))
      throw new MemoryError(
        "MEMORY_NOT_FOUND",
        source,
        `There is no catalog ${catalog}. Read memory:// for the catalogs.`,
      );
    const words = wordsOf(target.query);
    let texts = "";
    for (const ref of await this.refsOf(target)) {
      const address = addressOf(pathOf(ref));
      const text = (await this.current(ref))?.text ?? "";
      if (containsWords(`${address}\n${text}`, words)) texts += addressLines(address, text);
    }
    return texts;
  }

  private async indexText(): Promise<string> {
    const lines = ["# Memory store", "", "Catalogs:"];
    for (const name of await this.catalogNames()) {
      const description = await this.current({ catalog: name, name: CATALOG_NAME });
      const count = (await this.provider.listRecords(name)).length;
      let summary: string;
      try {
        summary = validateRecord(description?.text ?? "", true).summary;
      } catch (error) {
        summary = `invalid catalog: ${error instanceof RecordError ? error.code : "MEMORY_RECORD_INVALID"}`;
      }
      lines.push(`- ${SCHEME}${name} (${count} record${count === 1 ? "" : "s"}): ${summary}`);
    }
    const loose = await this.provider.listRecords();
    if (loose.length > 0) {
      lines.push("", "Root records:");
      for (const ref of loose) {
        const record = await this.current(ref);
        lines.push(`- ${addressOf(pathOf(ref))} · ${summaryOf(record?.text ?? "", false)}`);
      }
    }
    lines.push("", "Read a catalog to list its records.", "", "The form of a record:", RECORD_FORM);
    return `${lines.join("\n")}\n`;
  }

  private async catalogText(catalog: string): Promise<string> {
    const description = await this.current({ catalog, name: CATALOG_NAME });
    if (!description) {
      throw new MemoryError(
        "MEMORY_NOT_FOUND",
        SCHEME + catalog,
        `Catalog ${catalog} does not exist. Create it by writing ${SCHEME}${catalog}/_catalog.`,
      );
    }
    const lines = [
      `# Catalog ${catalog}`,
      "",
      `Description (${SCHEME}${catalog}/_catalog): ${summaryOf(description.text, true)}`,
      "",
      "Records:",
    ];
    const refs = await this.provider.listRecords(catalog);
    for (const ref of refs) {
      const record = await this.current(ref);
      lines.push(`- ${addressOf(pathOf(ref))} · ${summaryOf(record?.text ?? "", false)}`);
    }
    if (refs.length === 0) lines.push("(none)", "", "The form of a record:", RECORD_FORM);
    return `${lines.join("\n")}\n`;
  }

  /** Check a record's text against the record rules; throws MemoryError naming the problem. */
  private validate(target: RecordTarget, text: string): void {
    try {
      validateRecord(text, target.isCatalog);
    } catch (error) {
      if (error instanceof RecordError) {
        throw new MemoryError(error.code, target.source, error.message);
      }
      throw error;
    }
  }

  /** Create a record or replace one this session has read. */
  async write(source: string, text: string): Promise<MemorySaved> {
    const target = await this.recordAt(source);
    const current = await this.current(target.ref);
    if (current) {
      const seen = this.observed.get(target.relativePath);
      if (seen === undefined) {
        throw new MemoryError(
          "MEMORY_READ_FIRST",
          target.source,
          `${target.source} exists. Read it, then write again, or use edit.`,
        );
      }
      if (seen !== current.version) {
        throw new MemoryError(
          "MEMORY_CONFLICT",
          target.source,
          `${target.source} changed since you read it. Read it again and redo the edit.`,
        );
      }
      if (current.text === text) return { source: target.source, unchanged: true, version: seen };
    }
    this.validate(target, text);
    const saved = await guarded(target.source, "write", () =>
      this.provider.write(target.ref, text, { expectedVersion: current?.version ?? null }),
    );
    this.observed.set(target.relativePath, saved.version);
    return {
      source: target.source,
      created: current === undefined,
      version: saved.version,
      ...(saved.commit === undefined ? {} : { commit: saved.commit }),
    };
  }

  /** Save an edit made on the text of `baseVersion`. */
  async edit(source: string, text: string, baseVersion: string): Promise<MemorySaved> {
    const target = await this.recordAt(source);
    const current = await this.current(target.ref);
    if (!current) {
      throw new MemoryError(
        "MEMORY_NOT_FOUND",
        target.source,
        `${target.source} does not exist. Create it with write.`,
      );
    }
    if (current.version !== baseVersion) {
      throw new MemoryError(
        "MEMORY_CONFLICT",
        target.source,
        `${target.source} changed during the edit. Read it again and redo the edit.`,
      );
    }
    if (current.text === text) {
      return { source: target.source, unchanged: true, version: baseVersion };
    }
    if (text.trim() === "") {
      throw new MemoryError(
        "MEMORY_EMPTY_RECORD",
        target.source,
        `To remove ${target.source}, delete it with path alone.`,
      );
    }
    this.validate(target, text);
    const saved = await guarded(target.source, "write", () =>
      this.provider.write(target.ref, text, { expectedVersion: baseVersion }),
    );
    if (this.observed.has(target.relativePath))
      this.observed.set(target.relativePath, saved.version);
    return {
      source: target.source,
      version: saved.version,
      ...(saved.commit === undefined ? {} : { commit: saved.commit }),
    };
  }

  /** Delete a record, or an empty catalog with its description. */
  async remove(source: string): Promise<MemorySaved> {
    let target = await this.target(source);
    if (target.kind === "store" || target.kind === "texts") {
      throw new MemoryError(
        "MEMORY_READ_ONLY",
        target.source,
        "Only a record or an empty catalog can be deleted.",
      );
    }
    if (target.kind === "catalog") {
      target = this.recordTarget({ catalog: target.catalog, name: CATALOG_NAME });
    }
    const record = target;
    const receipt = await guarded(record.source, "write", () => this.provider.remove(record.ref));
    this.observed.delete(record.relativePath);
    return {
      source: record.source,
      ...(receipt.commit === undefined ? {} : { commit: receipt.commit }),
    };
  }

  /** Rename a record or move it to another catalog. */
  async move(source: string, destination: string): Promise<MemorySaved> {
    const from = await this.recordAt(source);
    const to = await this.recordAt(destination);
    if (from.isCatalog || to.isCatalog) {
      throw new MemoryError(
        "MEMORY_CATALOG_MOVE_UNSUPPORTED",
        from.isCatalog ? from.source : to.source,
        "Catalogs cannot be moved. Create the new catalog, move its records, then delete the old one.",
      );
    }
    if (from.relativePath === to.relativePath) {
      if (!(await this.current(from.ref))) {
        throw new MemoryError("MEMORY_NOT_FOUND", from.source, `${from.source} does not exist.`);
      }
      return { source: to.source, unchanged: true };
    }
    const receipt = await guarded(from.source, "move", async () => {
      try {
        return await this.provider.move(from.ref, to.ref);
      } catch (error) {
        // The target's placement failures belong to the target.
        if (error instanceof AgentDataError && error.code !== "AGENT_DATA_RECORD_NOT_FOUND") {
          throw mapFailure(error, to.source, "move");
        }
        throw error;
      }
    });
    const seen = this.observed.get(from.relativePath);
    this.observed.delete(from.relativePath);
    if (seen) this.observed.set(to.relativePath, seen);
    return {
      source: to.source,
      from: from.source,
      ...(receipt.commit === undefined ? {} : { commit: receipt.commit }),
    };
  }

  /** The refs of the records under a scope target. */
  private async refsOf(target: Target): Promise<MemoryRef[]> {
    if (target.kind === "record") return [target.ref];
    if (target.kind !== "store" && target.catalog !== undefined) {
      return [
        { catalog: target.catalog, name: CATALOG_NAME },
        ...(await this.provider.listRecords(target.catalog)),
      ];
    }
    const refs: MemoryRef[] = [...(await this.provider.listRecords())];
    for (const catalog of await this.catalogNames()) {
      refs.push({ catalog, name: CATALOG_NAME }, ...(await this.provider.listRecords(catalog)));
    }
    return refs;
  }

  /** Find literal or `regex:` matches line by line in the records under a scope address. */
  async search(
    scope: string,
    query: string,
    options: SearchOptions = {},
  ): Promise<{
    readonly source: string;
    readonly matches: SearchMatch[];
    readonly complete: boolean;
  }> {
    const { caseSensitive = false, wholeWord = false, limit = 50 } = options;
    const target = await this.target(scope);
    const refs = await this.refsOf(target);
    let pattern: RegExp;
    try {
      const body = query.startsWith("regex:")
        ? query.slice(6)
        : query.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      pattern = new RegExp(wholeWord ? `\\b(?:${body})\\b` : body, caseSensitive ? "gu" : "giu");
    } catch {
      throw new MemoryError(
        "MEMORY_SEARCH_INVALID",
        target.source,
        "The regular expression is invalid.",
      );
    }
    const matches: SearchMatch[] = [];
    let complete = true;
    scan: for (const ref of refs) {
      const record = await this.current(ref).catch(() => undefined);
      if (!record) continue;
      for (const [index, lineText] of record.text.split(/\r?\n/u).entries()) {
        for (const match of lineText.matchAll(pattern)) {
          if (!match[0]) continue;
          if (matches.length >= limit) {
            complete = false;
            break scan;
          }
          matches.push({
            source: addressOf(pathOf(ref)),
            lineNumber: index + 1,
            startColumn: match.index,
            endColumn: match.index + match[0].length,
            matchedText: match[0],
            lineText,
          });
        }
      }
    }
    return { source: target.source, matches, complete };
  }
}
