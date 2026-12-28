import path from "node:path";

import type { SavedChange } from "#src/api/mutation-result.ts";
import { type SavedFile, savedLine } from "./saved-lines.ts";

/** What the agent gets after its edits: one line for each file, then the new problems. */
export function savedReport(results: readonly SavedChange[], cwd: string): string {
  const notices = results.flatMap((result) =>
    problemNotices(result).map((notice) => `${result.path}: ${notice}`),
  );
  return [...savedLines(results, cwd), ...new Set(notices)].join("\n");
}

/** One line for each file, from its text before the first edit of the script to the last one. */
function savedLines(results: readonly SavedChange[], cwd: string): string[] {
  const files = new Map<string, SavedFile>();
  for (const { path: source, created, before, after } of results) {
    const inside = source.startsWith(`${cwd}${path.sep}`);
    const first = files.get(source);
    files.set(source, {
      path: inside ? path.relative(cwd, source) : source,
      before: first === undefined ? (created ? null : before) : first.before,
      after,
    });
  }
  return [...files.values()].map(savedLine);
}

/** Feedback of hooks and checks, without diffs or file text. */
function problemNotices({ formatting, diffStatuses }: SavedChange): string[] {
  const notices = new Set<string>();
  if (formatting.status === "failed") notices.add("Formatting failed.");
  if (formatting.status === "skipped-syntax") notices.add("Syntax diagnostics detected.");
  if (
    diffStatuses.some(
      (status) =>
        status.origin === undefined &&
        (status.tone === "warning" || status.tone === "error") &&
        (status.formattingStatus === undefined || status.formattingStatus !== formatting.status),
    )
  )
    notices.add("Post-edit processing was interrupted or incomplete.");
  for (const status of diffStatuses) if (status.origin !== undefined) notices.add(status.text);
  return [...notices];
}
