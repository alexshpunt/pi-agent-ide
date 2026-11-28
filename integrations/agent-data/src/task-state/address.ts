import { normalizeTaskId, RESERVED_SECTIONS, SECTION_NAME } from "#agent-data/identifiers.ts";
import type { TaskFilter } from "#agent-data/providers.ts";

/** Parsed `task://` addresses. Identifiers are case-insensitive; the canonical form is upper case. */
export type TaskAddress =
  | { readonly kind: "overview"; readonly identifier: string; readonly source: string }
  | {
      readonly kind: "section";
      readonly identifier: string;
      readonly section: string;
      readonly source: string;
    }
  | {
      readonly kind: "history";
      readonly identifier: string;
      readonly section: string;
      readonly source: string;
    }
  | {
      readonly kind: "version";
      readonly identifier: string;
      readonly section: string;
      readonly version: number;
      readonly source: string;
    }
  | { readonly kind: "milestones"; readonly identifier: string; readonly source: string }
  | { readonly kind: "milestone-new"; readonly identifier: string; readonly source: string }
  | { readonly kind: "sync"; readonly identifier: string; readonly source: string }
  /** `task://`, optionally filtered: the tasks of the project's task provider, newest first. */
  | { readonly kind: "list"; readonly filter: TaskFilter; readonly source: string }
  /** `task://new`: write a JSON object to create a task. */
  | { readonly kind: "task-new"; readonly source: string }
  /** One field of the task card, edited like a file. */
  | {
      readonly kind: "field";
      readonly identifier: string;
      readonly field: CardField;
      readonly source: string;
    }
  | { readonly kind: "comments"; readonly identifier: string; readonly source: string }
  | { readonly kind: "comment-new"; readonly identifier: string; readonly source: string };

export type SectionAddress = Extract<TaskAddress, { kind: "section" }>;
export type FieldAddress = Extract<TaskAddress, { kind: "field" }>;

export const SCHEME = "task://";
export const CARD_FIELDS = ["title", "status", "labels", "assignee", "description"] as const;
export type CardField = (typeof CARD_FIELDS)[number];
const LIST_KEYS = ["status", "label", "assignee", "query", "limit", "cursor"] as const;
const MAX_LIST_LIMIT = 250;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9]*-[1-9]\d*$/u;

export function isTaskSource(value: unknown): value is string {
  return typeof value === "string" && value.toLowerCase().startsWith(SCHEME);
}

export function issueSource(identifier: string): string {
  return `${SCHEME}${identifier}`;
}

export function sectionSource(identifier: string, section: string): string {
  return `${SCHEME}${identifier}/${section}`;
}

function canonicalIdentifier(raw: string): string | undefined {
  if (!IDENTIFIER.test(raw)) return undefined;
  try {
    return normalizeTaskId(raw);
  } catch {
    return undefined;
  }
}

function parseListFilter(query: string): TaskFilter | undefined {
  const params = new URLSearchParams(query);
  const filter: Record<string, string | number> = {};
  for (const [key, value] of params) {
    if (!(LIST_KEYS as readonly string[]).includes(key) || key in filter || !value)
      return undefined;
    if (key === "limit") {
      const limit = Number(value);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) return undefined;
      filter[key] = limit;
    } else filter[key] = value;
  }
  return filter as TaskFilter;
}

/** The canonical `task://?...` address of a filter, as shown in a continuation link. */
export function listSource(filter: TaskFilter): string {
  const params = new URLSearchParams();
  for (const key of LIST_KEYS) {
    const value = filter[key];
    if (value !== undefined) params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `${SCHEME}?${query}` : SCHEME;
}

/** Parse a `task://` address; undefined means the value is not a valid task address. */
export function parseTaskAddress(value: string): TaskAddress | undefined {
  if (!isTaskSource(value)) return undefined;
  const [pathPart = "", ...queryParts] = value.slice(SCHEME.length).split("?");
  const query = queryParts.join("?");
  const rest = pathPart.replace(/\/+$/u, "");
  if (rest === "" || (rest.toLowerCase() === "new" && !queryParts.length)) {
    if (rest !== "") return { kind: "task-new", source: `${SCHEME}new` };
    const filter = parseListFilter(query);
    return filter ? { kind: "list", filter, source: listSource(filter) } : undefined;
  }
  if (queryParts.length) return undefined;
  const parts: (string | undefined)[] = rest.split("/");
  const [rawIdentifier, name, leaf, ...extra] = parts;
  if (!rawIdentifier || extra.length > 0) return undefined;
  const identifier = canonicalIdentifier(rawIdentifier);
  if (!identifier) return undefined;
  const base = issueSource(identifier);
  if (name === undefined) return { kind: "overview", identifier, source: base };
  if (name === "milestones") {
    if (leaf === undefined) return { kind: "milestones", identifier, source: `${base}/milestones` };
    if (leaf === "new")
      return { kind: "milestone-new", identifier, source: `${base}/milestones/new` };
    return undefined;
  }
  if (name === "comments") {
    if (leaf === undefined) return { kind: "comments", identifier, source: `${base}/comments` };
    if (leaf === "new") return { kind: "comment-new", identifier, source: `${base}/comments/new` };
    return undefined;
  }
  const field = CARD_FIELDS.find((candidate) => candidate === name);
  if (field)
    return leaf === undefined
      ? { kind: "field", identifier, field, source: `${base}/${field}` }
      : undefined;
  if (name === "sync")
    return leaf === undefined ? { kind: "sync", identifier, source: `${base}/sync` } : undefined;
  if (!SECTION_NAME.test(name) || RESERVED_SECTIONS.has(name)) return undefined;
  const source = sectionSource(identifier, name);
  if (leaf === undefined) return { kind: "section", identifier, section: name, source };
  if (leaf === "history")
    return { kind: "history", identifier, section: name, source: `${source}/history` };
  const version = /^v([1-9]\d{0,15})$/u.exec(leaf);
  if (version && Number.isSafeInteger(Number(version[1])))
    return {
      kind: "version",
      identifier,
      section: name,
      version: Number(version[1]),
      source: `${source}/v${version[1]}`,
    };
  return undefined;
}
