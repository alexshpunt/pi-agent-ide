import { slug } from "./record.ts";

export const SCHEME = "memory://";
export const CATALOG_NAME = "_catalog";

export type MemoryErrorEffect = "not-applied" | "applied" | "unknown";

/** A failed memory operation. `code` and `source` are safe to show; `message` says what to do. */
export class MemoryError extends Error {
  readonly code: string;
  readonly source: string;
  readonly effect: MemoryErrorEffect;

  constructor(
    code: string,
    source: string,
    message: string,
    effect: MemoryErrorEffect = "not-applied",
  ) {
    super(message);
    this.name = "MemoryError";
    this.code = code;
    this.source = source;
    this.effect = effect;
  }
}

export function isMemorySource(value: unknown): value is string {
  return typeof value === "string" && value.toLowerCase().startsWith(SCHEME);
}

export type ParsedAddress =
  | { readonly kind: "store" }
  /** The texts of the store or of one catalog, all or only those that contain the words. */
  | { readonly kind: "texts"; readonly catalog?: string; readonly query: string }
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "catalog"; readonly catalog: string }
  | { readonly kind: "record"; readonly catalog: string; readonly name: string }
  | { readonly kind: "catalog-record"; readonly catalog: string };

/**
 * Parse a memory:// address without touching the store. Kinds: `store` (memory://),
 * `name` (memory://<name>: a catalog or a root record), `catalog` (memory://<catalog>/),
 * `record` (memory://<catalog>/<name>), `catalog-record` (memory://<catalog>/_catalog) and
 * `texts` (memory://?query=<words>, memory://*, also with a catalog).
 */
export function parseAddress(value: string): ParsedAddress {
  if (!isMemorySource(value)) {
    throw new MemoryError("MEMORY_ADDRESS_INVALID", String(value), "Use a memory:// address.");
  }
  const rest = value.slice(SCHEME.length);
  const parts = rest.split("/").map((part) => part.replace(/\.md$/u, ""));
  const invalid = (): MemoryError =>
    new MemoryError(
      "MEMORY_ADDRESS_INVALID",
      value,
      "Use memory://, memory://<catalog>, memory://<catalog>/<name> or memory://<catalog>/_catalog, " +
        "with lowercase letters, digits and hyphens. memory://?query=words searches, and memory://* gives all texts",
    );
  if (rest === "") return { kind: "store" };
  const texts: { readonly catalog?: string; readonly query?: string } | undefined =
    /^(?<catalog>[^/?*]*)\/?(?:\*|\?(?<query>.*))$/u.exec(rest)?.groups;
  if (texts !== undefined) {
    const { catalog = "", query } = texts;
    const words = query === undefined ? "" : new URLSearchParams(query).get("query")?.trim();
    if ((catalog !== "" && !slug.test(catalog)) || (query !== undefined && !words)) throw invalid();
    return { kind: "texts", query: words ?? "", ...(catalog !== "" && { catalog }) };
  }
  const [first = "", second = ""] = parts;
  if (parts.length === 1) {
    if (!slug.test(first)) throw invalid();
    return { kind: "name", name: first };
  }
  if (parts.length === 2 && slug.test(first)) {
    if (second === "") return { kind: "catalog", catalog: first };
    if (second === CATALOG_NAME) return { kind: "catalog-record", catalog: first };
    if (slug.test(second)) return { kind: "record", catalog: first, name: second };
  }
  throw invalid();
}

/** The memory:// address of a store-relative file path such as `toys/ball.md`. */
export function addressOf(relativePath: string): string {
  return SCHEME + relativePath.replace(/\.md$/u, "");
}
