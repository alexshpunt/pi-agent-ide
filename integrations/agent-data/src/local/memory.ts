import { createHash } from "node:crypto";
import { AgentDataError } from "#agent-data/errors.ts";
import { CATALOG_RECORD, MEMORY_NAME, checkMemoryName, invalid } from "#agent-data/identifiers.ts";
import type {
  MemoryProvider,
  MemoryRecord,
  MemoryRef,
  MemoryWrite,
  Receipt,
} from "#agent-data/providers.ts";
import type { LocalStore } from "./store.ts";

/** The version of a record: the first 12 hex digits of the SHA-256 of its text. */
export function memoryVersion(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export const MEMORY_FOLDER = "memory";
/** With this file in the folder of the memory, nothing in it changes. Its text tells an agent why. */
export const CLOSED_FILE = "CLOSED";

function describe(ref: MemoryRef): string {
  return ref.catalog === undefined ? ref.name : `${ref.catalog}/${ref.name}`;
}

function check(ref: MemoryRef): void {
  if (ref.catalog === undefined) {
    checkMemoryName(ref.name);
    return;
  }
  checkMemoryName(ref.catalog);
  if (ref.name !== CATALOG_RECORD) checkMemoryName(ref.name);
}

/**
 * Memory as Markdown files in the layout of a memory store: `<catalog>/_catalog.md`,
 * `<catalog>/<name>.md` and root records `<name>.md`, below `memory/` of the store folder (or
 * the folder itself with an empty `prefix`).
 */
export class LocalMemoryProvider implements MemoryProvider {
  private readonly prefix: string;
  private readonly store: LocalStore;

  constructor(store: LocalStore, options: { readonly prefix?: string } = {}) {
    this.store = store;
    this.prefix = options.prefix ?? MEMORY_FOLDER;
  }

  private folder(catalog?: string): string {
    const parts = [this.prefix, catalog].filter((part): part is string => Boolean(part));
    return parts.join("/");
  }

  private changing<T>(work: () => Promise<T>): Promise<T> {
    return this.store.transaction(async () => {
      const reason = await this.store.read(`${this.folder()}/${CLOSED_FILE}`.replace(/^\//u, ""));
      if (reason === undefined) return work();
      throw new AgentDataError(
        "AGENT_DATA_REQUEST_FAILED",
        "The memory is closed.",
        "not-applied",
        reason.trim(),
      );
    });
  }

  private file(ref: MemoryRef): string {
    return `${this.folder(ref.catalog)}/${ref.name}.md`.replace(/^\//u, "");
  }

  private async hasCatalog(catalog: string): Promise<boolean> {
    return (await this.store.read(this.file({ catalog, name: CATALOG_RECORD }))) !== undefined;
  }

  async listCatalogs(): Promise<readonly string[]> {
    const catalogs: string[] = [];
    for (const name of await this.store.names(this.folder())) {
      if (MEMORY_NAME.test(name) && (await this.hasCatalog(name))) catalogs.push(name);
    }
    return catalogs;
  }

  async listRecords(catalog?: string): Promise<readonly MemoryRef[]> {
    if (catalog !== undefined) checkMemoryName(catalog);
    return (await this.store.names(this.folder(catalog)))
      .filter((name) => name.endsWith(".md") && MEMORY_NAME.test(name.slice(0, -3)))
      .map((name) => ({ ...(catalog === undefined ? {} : { catalog }), name: name.slice(0, -3) }));
  }

  async read(ref: MemoryRef): Promise<MemoryRecord> {
    check(ref);
    const text = await this.store.read(this.file(ref));
    if (text === undefined) {
      throw new AgentDataError(
        "AGENT_DATA_RECORD_NOT_FOUND",
        `Memory record ${describe(ref)} does not exist.`,
      );
    }
    return { ref, text, version: memoryVersion(text) };
  }

  /** Placement rules that hold for every record: a catalog before its records, no shared names. */
  private async checkPlacement(ref: MemoryRef): Promise<void> {
    if (ref.catalog === undefined) {
      if (await this.hasCatalog(ref.name)) {
        throw new AgentDataError(
          "AGENT_DATA_ALREADY_EXISTS",
          `A catalog ${ref.name} already has this name.`,
        );
      }
    } else if (ref.name === CATALOG_RECORD) {
      if ((await this.store.read(this.file({ name: ref.catalog }))) !== undefined) {
        throw new AgentDataError(
          "AGENT_DATA_ALREADY_EXISTS",
          `A root record ${ref.catalog} already has this name.`,
        );
      }
    } else if (!(await this.hasCatalog(ref.catalog))) {
      throw new AgentDataError(
        "AGENT_DATA_PARENT_MISSING",
        `Catalog ${ref.catalog} has no description yet.`,
      );
    }
  }

  async write(
    ref: MemoryRef,
    text: string,
    options: { readonly expectedVersion: string | null },
  ): Promise<Receipt & MemoryWrite> {
    check(ref);
    if (typeof text !== "string") throw invalid("A record is text.");
    if (ref.catalog === undefined && ref.name === CATALOG_RECORD)
      throw invalid("A catalog description needs its catalog.");
    return this.changing(async () => {
      const current = await this.store.read(this.file(ref));
      if (options.expectedVersion === null) {
        if (current !== undefined) {
          throw new AgentDataError(
            "AGENT_DATA_CONFLICT",
            `Memory record ${describe(ref)} already exists.`,
          );
        }
      } else {
        if (current === undefined) {
          throw new AgentDataError(
            "AGENT_DATA_RECORD_NOT_FOUND",
            `Memory record ${describe(ref)} does not exist.`,
          );
        }
        if (memoryVersion(current) !== options.expectedVersion) {
          throw new AgentDataError(
            "AGENT_DATA_CONFLICT",
            `Memory record ${describe(ref)} changed.`,
          );
        }
        if (current === text) return { status: "unchanged", version: options.expectedVersion };
      }
      await this.checkPlacement(ref);
      const receipt = await this.store.save(
        [{ path: this.file(ref), text }],
        `Memory: ${current === undefined ? "Add" : "Update"} ${describe(ref)}`,
      );
      return {
        ...receipt,
        status: current === undefined ? "created" : "updated",
        version: memoryVersion(text),
      };
    });
  }

  async remove(
    ref: MemoryRef,
    options: { readonly expectedVersion?: string } = {},
  ): Promise<Receipt> {
    check(ref);
    return this.changing(async () => {
      const current = await this.store.read(this.file(ref));
      if (current === undefined) {
        throw new AgentDataError(
          "AGENT_DATA_RECORD_NOT_FOUND",
          `Memory record ${describe(ref)} does not exist.`,
        );
      }
      if (
        options.expectedVersion !== undefined &&
        memoryVersion(current) !== options.expectedVersion
      ) {
        throw new AgentDataError("AGENT_DATA_CONFLICT", `Memory record ${describe(ref)} changed.`);
      }
      if (ref.catalog !== undefined && ref.name === CATALOG_RECORD) {
        const left = await this.listRecords(ref.catalog);
        if (left.length > 0) {
          throw new AgentDataError(
            "AGENT_DATA_NOT_EMPTY",
            `Catalog ${ref.catalog} still holds ${left.length} record(s).`,
          );
        }
      }
      return this.store.save(
        [{ path: this.file(ref), text: undefined }],
        `Memory: Delete ${describe(ref)}`,
      );
    });
  }

  async move(from: MemoryRef, to: MemoryRef): Promise<Receipt> {
    check(from);
    check(to);
    if (from.name === CATALOG_RECORD || to.name === CATALOG_RECORD) {
      throw invalid("A catalog description cannot move.");
    }
    return this.changing(async () => {
      const text = await this.store.read(this.file(from));
      if (text === undefined) {
        throw new AgentDataError(
          "AGENT_DATA_RECORD_NOT_FOUND",
          `Memory record ${describe(from)} does not exist.`,
        );
      }
      if (from.catalog === to.catalog && from.name === to.name) return {};
      if ((await this.store.read(this.file(to))) !== undefined) {
        throw new AgentDataError(
          "AGENT_DATA_ALREADY_EXISTS",
          `Memory record ${describe(to)} already exists.`,
        );
      }
      await this.checkPlacement(to);
      return this.store.save(
        [
          { path: this.file(from), text: undefined },
          { path: this.file(to), text },
        ],
        `Memory: Move ${describe(from)} -> ${describe(to)}`,
      );
    });
  }
}
