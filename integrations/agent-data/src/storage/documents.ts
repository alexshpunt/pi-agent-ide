import { isMap, parseDocument, stringify } from "yaml";
import { AgentDataError } from "#agent-data/errors.ts";

/** A Markdown file with YAML front matter. */
export interface MarkdownDocument {
  readonly data: Readonly<Record<string, unknown>>;
  /** Exactly the text the caller saved. */
  readonly body: string;
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)^---(?:\r?\n|$)/mu;

/** `---`, the YAML mapping, `---`, a blank line, then the body verbatim. */
export function formatDocument(data: Readonly<Record<string, unknown>>, body: string): string {
  return `---\n${stringify(data, { lineWidth: 0 })}---\n\n${body}`;
}

/** Parse a document written by `formatDocument`; `file` names the file in the error. */
export function parseMarkdown(text: string, file: string): MarkdownDocument {
  const match = FRONT_MATTER.exec(text);
  if (match?.index !== 0) throw corrupt(file, "front matter is missing");
  const parsed = parseDocument(match[1], { version: "1.2", stringKeys: true });
  if (!isMap(parsed.contents) || parsed.errors.length > 0)
    throw corrupt(file, "front matter is not a YAML mapping");
  const rest = text.slice(match[0].length);
  return {
    data: parsed.toJS({ maxAliasCount: 0 }) as Record<string, unknown>,
    body: rest.startsWith("\n") ? rest.slice(1) : rest,
  };
}

function corrupt(file: string, reason: string): AgentDataError {
  return new AgentDataError("AGENT_DATA_CORRUPT_FILE", `${file}: ${reason}`);
}

export function stringField(
  data: Readonly<Record<string, unknown>>,
  key: string,
  file: string,
): string {
  const value = data[key];
  if (typeof value !== "string") throw corrupt(file, `"${key}" must be a string`);
  return value;
}

export function integerField(
  data: Readonly<Record<string, unknown>>,
  key: string,
  file: string,
): number {
  const value = data[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw corrupt(file, `"${key}" must be a whole number`);
  }
  return value;
}

export function optionalStringField(
  data: Readonly<Record<string, unknown>>,
  key: string,
  file: string,
): string | undefined {
  return data[key] === undefined || data[key] === null ? undefined : stringField(data, key, file);
}

export function stringListField(
  data: Readonly<Record<string, unknown>>,
  key: string,
  file: string,
): string[] {
  const value = data[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw corrupt(file, `"${key}" must be a list of strings`);
  }
  return value as string[];
}
