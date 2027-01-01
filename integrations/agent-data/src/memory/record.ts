import { isMap, parseDocument } from "yaml";

/** The file name of a catalog's description. */
export const CATALOG_FILE = "_catalog.md";
export const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const entryName = /^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u;
export const RECORD_KINDS = ["fact", "reading", "episode"] as const;
/** Shown where an agent meets the store, and when a record has no valid front matter. */
export const RECORD_FORM = `---
kind: fact (the user's own statement), reading (an interpretation) or episode (a past event)
summary: one line with the people, places, names and dates in it; a record is found by its summary
date: YYYY-MM-DD, when it was said
source_session: ID of the Pi session where it was said
---
Text`;

/** What a store accepts as a record. */
export interface RecordRules {
  readonly kinds: readonly string[];
  /** Whether a record must name its source session. Without this, the store keeps the session itself. */
  readonly needsSession: boolean;
  readonly form: string;
}

const LOCAL_RULES: RecordRules = { kinds: RECORD_KINDS, needsSession: true, form: RECORD_FORM };
const invisible = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const sessionId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const frontMatter = /^\uFEFF?---\r?\n([\s\S]*?)^---(?:\r?\n|$)/mu;

/** A record that breaks the store rules. `code` is stable and safe to show; `message` says how to fix it. */
export class RecordError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RecordError";
    this.code = code;
  }
}

export interface RecordMetadata {
  readonly kind: string;
  readonly summary: string;
  readonly date?: string;
  readonly source_session?: string;
  readonly tags: readonly string[];
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Split a record into its YAML front matter and Markdown body. */
export function splitRecord(
  text: string,
  form: string = RECORD_FORM,
): { readonly yaml: string; readonly body: string } {
  const match = frontMatter.exec(text);
  if (!match || match.index !== 0) {
    throw new RecordError(
      "MEMORY_FRONT_MATTER_MISSING",
      `The text needs front matter. The form of a record:\n${form}\n`,
    );
  }
  return { yaml: match[1], body: text.slice(match[0].length) };
}

/**
 * Validate record metadata. Catalogs need `kind: catalog` and a summary; records need
 * a kind, a summary, the source date and, if the store needs it, the source session ID.
 */
export function parseMetadata(
  yaml: string,
  catalog: boolean,
  { kinds, needsSession, form }: RecordRules = LOCAL_RULES,
): RecordMetadata {
  const doc = parseDocument(yaml, { version: "1.2", stringKeys: true });
  if (!isMap(doc.contents) || doc.errors.length > 0 || doc.warnings.length > 0) {
    throw new RecordError(
      "MEMORY_FRONT_MATTER_INVALID",
      `The front matter is not a valid YAML mapping. The form of a record:\n${form}\n`,
    );
  }
  const fields = doc.toJS({ maxAliasCount: 0 }) as Record<string, unknown>;
  const { kind, summary, date, source_session, tags } = fields;
  if (catalog ? kind !== "catalog" : typeof kind !== "string" || !kinds.includes(kind)) {
    throw catalog
      ? new RecordError("MEMORY_CATALOG_KIND_INVALID", "A catalog needs `kind: catalog`.")
      : new RecordError("MEMORY_KIND_INVALID", `\`kind\` must be one of: ${kinds.join(", ")}.`);
  }
  // Pi Agent IDE shows the agent only the code, so each code names its fix.
  if (typeof summary !== "string" || !summary.trim()) {
    throw new RecordError("MEMORY_SUMMARY_MISSING", "`summary` must be a non-empty string.");
  }
  if (summary !== summary.trim() || invisible.test(summary)) {
    throw new RecordError(
      "MEMORY_SUMMARY_NOT_ONE_LINE",
      "`summary` must be one line without line breaks, control characters or surrounding spaces.",
    );
  }
  if (!catalog && !isDate(date)) {
    throw new RecordError(
      "MEMORY_DATE_INVALID",
      "`date` must be a real date written as YYYY-MM-DD.",
    );
  }
  const isLeftOut = source_session === undefined && !needsSession;
  if (
    !catalog &&
    !isLeftOut &&
    (typeof source_session !== "string" || !sessionId.test(source_session))
  ) {
    throw new RecordError(
      "MEMORY_SESSION_INVALID",
      "`source_session` must be the source Pi session ID.",
    );
  }
  if (
    tags !== undefined &&
    (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string" || !tag.trim()))
  ) {
    throw new RecordError("MEMORY_TAGS_INVALID", "`tags` must be a list of non-empty strings.");
  }
  return {
    kind: kind as string,
    summary,
    ...(catalog ? {} : { date: date as string }),
    ...(catalog || isLeftOut ? {} : { source_session: source_session as string }),
    tags: (tags as string[] | undefined) ?? [],
  };
}

/** Validate a whole record text. Returns its metadata and body. */
export function validateRecord(
  text: string,
  catalog: boolean,
  rules: RecordRules = LOCAL_RULES,
): RecordMetadata & { readonly body: string } {
  const { yaml, body } = splitRecord(text, rules.form);
  return { ...parseMetadata(yaml, catalog, rules), body };
}

/**
 * Check a store-relative path. Records live at the root or one directory below it;
 * a directory holds records only next to its catalog file.
 */
export function classifyPath(relativePath: string): {
  readonly catalog: boolean;
  readonly directory: string | undefined;
} {
  const parts = relativePath.split("/");
  const [first = "", second = ""] = parts;
  if (parts.length === 1 && entryName.test(first)) return { catalog: false, directory: undefined };
  if (parts.length === 2 && slug.test(first)) {
    if (second === CATALOG_FILE) return { catalog: true, directory: first };
    if (entryName.test(second)) return { catalog: false, directory: first };
  }
  throw new RecordError(
    "MEMORY_NAME_INVALID",
    "Use `name.md` or `directory/name.md` with lowercase letters, digits and hyphens; " +
      "a directory's catalog is `directory/_catalog.md`.",
  );
}
