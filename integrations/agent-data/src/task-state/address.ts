import { normalizeTaskId, SECTION_NAME } from "#agent-data/identifiers.ts";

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
  | { readonly kind: "sync"; readonly identifier: string; readonly source: string };

export type SectionAddress = Extract<TaskAddress, { kind: "section" }>;

export const SCHEME = "task://";
/** Names of other `task://<ID>/...` resources, which a section cannot take. */
const RESERVED = new Set(["milestones", "sync", "history"]);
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

/** Parse a `task://` address; undefined means the value is not a valid task memory address. */
export function parseTaskAddress(value: string): TaskAddress | undefined {
  if (!isTaskSource(value)) return undefined;
  const rest = value.slice(SCHEME.length).replace(/\/+$/u, "");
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
  if (name === "sync")
    return leaf === undefined ? { kind: "sync", identifier, source: `${base}/sync` } : undefined;
  if (!SECTION_NAME.test(name) || RESERVED.has(name)) return undefined;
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
