// The old `patch` operations of save_issue, turned into a V4A diff of the current description.
// Linear applies the diff to the content it holds at that moment and refuses all of it when a
// hunk no longer matches, so an edit made in between is never overwritten.
import { asArrayOfUnknown, asRecord } from "#axi/types.ts";

/** A patch that cannot be applied to the current content; nothing was sent. */
export class PatchRejected extends Error {}

const SIGNATURE = /(https:\/\/uploads\.linear\.app\/[^\s()<>"'?]+)\?signature=[\w.-]+/gu;

/** Stored text holds uploaded-file links without the temporary signature that reads add. */
export function unsigned(text: string): string {
  return text.replace(SIGNATURE, "$1");
}

function positions(content: string, needle: string): number[] {
  const found: number[] = [];
  for (let at = content.indexOf(needle); at >= 0; at = content.indexOf(needle, at + needle.length))
    found.push(at);
  return found;
}

function excerpt(content: string, at: number, length: number): string {
  const before = content.slice(Math.max(0, at - 30), at);
  const after = content.slice(at + length, at + length + 30);
  return `"…${before}«${content.slice(at, at + length)}»${after}…"`.replaceAll("\n", "\\n");
}

const MENTION_LINK = /\]\(<?https:\/\/linear\.app\//u;
const MENTION_TAG = /<\w+ id="[^"]*" label="([^"]*)" href="([^"]*)" \/>/gu;

/** Whether the text may hold a mention, which the public API shows as a markdown link. */
export const hasMention = (markdown: string): boolean => MENTION_LINK.test(markdown);

/** The patch with each link to a mention in `stored` written as the tag that `stored` holds. */
export function storedMentions(patch: unknown, stored: string): unknown {
  const tags = [...stored.matchAll(MENTION_TAG)];
  const asStored = (value: unknown) => {
    if (typeof value !== "string") return value;
    let text = value;
    // A replacer function keeps `$` in a mention's label literal.
    for (const [tag, label, href] of tags)
      text = text
        .replaceAll(`[${label}](${href})`, () => tag)
        .replaceAll(`[${label}](<${href}>)`, () => tag);
    return text;
  };
  return (
    asArrayOfUnknown(patch)?.map((operation) => {
      const fields = asRecord(operation);
      return fields
        ? Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, asStored(value)]))
        : operation;
    }) ?? patch
  );
}

/** Apply the operations in order with the old matching rules; all or nothing. */
export function applyPatch(current: string, patch: unknown): string {
  const operations = asArrayOfUnknown(patch);
  if (!operations || operations.length < 1 || operations.length > 50)
    throw new PatchRejected("Error: `patch` takes 1 to 50 operations.");
  return operations.reduce<string>((content, value, index) => {
    const operation = asRecord(value) ?? {};
    const name = String(operation.op);
    const fail = (problem: string): never => {
      throw new PatchRejected(
        `Error: Patch failed, nothing was saved. Operation ${index + 1} (${name}): ${problem}`,
      );
    };
    const given = (key: string, allowEmpty = false): string => {
      const value = operation[key];
      if (typeof value !== "string" || (!allowEmpty && value === ""))
        return fail(`\`${key}\` must be a ${allowEmpty ? "" : "non-empty "}string.`);
      return unsigned(value);
    };
    const locate = (key: string, needle: string, text: string, advice = ""): number => {
      const found = positions(text, needle);
      const first = found.at(0);
      if (first === undefined)
        return fail(
          `\`${key}\` not found in the current content. Fetch the latest content and copy the text exactly.`,
        );
      if (found.length === 1) return first;
      const listed = found
        .slice(0, 4)
        .map((at, number) => `${number + 1}. ${excerpt(text, at, needle.length)}`)
        .join("\n");
      return fail(
        `\`${key}\` matches ${found.length} locations:\n${listed}\nAdd surrounding text to make it unique${advice}.`,
      );
    };
    switch (name) {
      case "replace": {
        const before = given("old_string");
        const after = given("new_string", true);
        if (before === after) return fail("old_string and new_string are identical");
        if (operation.replace_all === true && content.includes(before))
          return content.split(before).join(after);
        const at = locate(
          "old_string",
          before,
          content,
          ", or set replace_all to replace every occurrence",
        );
        return content.slice(0, at) + after + content.slice(at + before.length);
      }
      case "insert_before":
      case "insert_after": {
        const anchor = given("anchor");
        const at =
          locate("anchor", anchor, content) + (name === "insert_after" ? anchor.length : 0);
        return content.slice(0, at) + given("text") + content.slice(at);
      }
      case "prepend": {
        return given("text") + content;
      }
      case "append": {
        return content + given("text");
      }
      case "replace_range": {
        const from = given("from");
        const to = given("to");
        const start = locate("from", from, content);
        const rest = content.slice(start + from.length);
        const end = start + from.length + locate("to", to, rest);
        return content.slice(0, start) + given("new_string", true) + content.slice(end);
      }
      default: {
        return fail("unknown operation.");
      }
    }
  }, current);
}

interface Change {
  /** First changed line of the current content, and the number of lines it replaces. */
  at: number;
  removed: number;
  added: string[];
}

/** Line changes between two texts, by longest common subsequence of the differing middle. */
function changes(before: string[], after: string[]): Change[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  const old = before.slice(head, before.length - tail);
  const next = after.slice(head, after.length - tail);
  if (!old.length && !next.length) return [];
  // A very large rewritten middle is sent as one change.
  if (old.length * next.length > 4_000_000) return [{ at: head, removed: old.length, added: next }];
  const width = next.length + 1;
  const common = new Uint32Array((old.length + 1) * width);
  const at = (i: number, j: number) => common[i * width + j] ?? 0;
  for (let i = old.length - 1; i >= 0; i--)
    for (let j = next.length - 1; j >= 0; j--)
      common[i * width + j] =
        old[i] === next[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
  const found: Change[] = [];
  let open: Change | undefined;
  for (let i = 0, j = 0; i < old.length || j < next.length;) {
    if (i < old.length && j < next.length && old[i] === next[j]) {
      open = undefined;
      i++;
      j++;
      continue;
    }
    if (!open) found.push((open = { at: head + i, removed: 0, added: [] }));
    if (j < next.length && (i >= old.length || at(i, j + 1) >= at(i + 1, j)))
      open.added.push(next[j++] ?? "");
    else {
      open.removed++;
      i++;
    }
  }
  return found;
}

function occurrences(lines: string[], block: string[]): number {
  let count = 0;
  for (let start = 0; start + block.length <= lines.length && count < 2; start++)
    if (block.every((line, index) => lines[start + index] === line)) count++;
  return count;
}

/** The V4A diff that turns `current` into `result`; each hunk's old lines occur only once. */
export function v4aDiff(current: string, result: string): string {
  const before = current.split("\n");
  // Matching may ignore surrounding blank space, so uniqueness has to hold without it.
  const trimmed = before.map((line) => line.trim());
  const spans = changes(before, result.split("\n")).map((change) => {
    let start = Math.max(0, change.at - 1);
    let end = Math.min(before.length, change.at + change.removed + 1);
    while (
      (start > 0 || end < before.length) &&
      occurrences(trimmed, trimmed.slice(start, end)) !== 1
    ) {
      start = Math.max(0, start - 1);
      end = Math.min(before.length, end + 1);
    }
    return { start, end, changes: [change] };
  });
  const hunks: typeof spans = [];
  for (const span of spans) {
    const last = hunks.at(-1);
    if (last && span.start <= last.end) {
      last.start = Math.min(last.start, span.start);
      last.end = Math.max(last.end, span.end);
      last.changes.push(...span.changes);
    } else hunks.push(span);
  }
  const lines = ["*** Begin Patch", "*** Update File: description.md"];
  for (const hunk of hunks) {
    lines.push("@@");
    let line = hunk.start;
    for (const change of hunk.changes) {
      while (line < change.at) lines.push(` ${before[line++]}`);
      for (let count = 0; count < change.removed; count++) lines.push(`-${before[line++]}`);
      for (const added of change.added) lines.push(`+${added}`);
    }
    while (line < hunk.end) lines.push(` ${before[line++]}`);
  }
  lines.push("*** End Patch");
  return lines.join("\n");
}
