import { AgentDataError } from "./errors.ts";

/** A task identifier such as `AGENT-12` or `LPT-1934`. Lookups are case-insensitive. */
const TASK_ID = /^([A-Za-z][A-Za-z0-9]{0,9})-([1-9]\d{0,9})$/u;
/** The prefix of local task identifiers. */
export const TASK_PREFIX = /^[A-Z][A-Z0-9]{0,9}$/u;
/** A section name; the reserved names below are other `task://<ID>/...` resources. */
export const SECTION_NAME = /^[a-z][a-z0-9-]{0,39}$/u;
export const RESERVED_SECTIONS: ReadonlySet<string> = new Set([
  "milestones",
  "sync",
  "history",
  "comments",
  "title",
  "status",
  "labels",
  "assignee",
  "description",
]);
/** A memory catalog or record name. */
export const MEMORY_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
/** The record name of a catalog's own description. */
export const CATALOG_RECORD = "_catalog";

export function invalid(message: string): AgentDataError {
  return new AgentDataError("AGENT_DATA_INVALID_ARGUMENT", message);
}

/** Split a task identifier into its upper case prefix and counter. */
export function parseTaskId(value: string): { readonly prefix: string; readonly number: number } {
  const match = TASK_ID.exec(value);
  if (!match) throw invalid(`Not a task identifier: ${JSON.stringify(value)}`);
  const [, prefix = "", digits = ""] = match;
  return { prefix: prefix.toUpperCase(), number: Number(digits) };
}

/** The canonical (upper case) form of a task identifier. */
export function normalizeTaskId(value: string): string {
  const { prefix, number } = parseTaskId(value);
  return `${prefix}-${number}`;
}

export function checkSectionName(value: string): string {
  if (!SECTION_NAME.test(value) || RESERVED_SECTIONS.has(value)) {
    throw invalid(`Not a section name: ${JSON.stringify(value)}`);
  }
  return value;
}

export function checkMemoryName(value: string): string {
  if (!MEMORY_NAME.test(value)) throw invalid(`Not a memory name: ${JSON.stringify(value)}`);
  return value;
}

export function checkOneLine(label: string, value: string, max = 500): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  ) {
    throw invalid(`${label} must be one non-empty line of at most ${max} characters.`);
  }
  return value;
}
