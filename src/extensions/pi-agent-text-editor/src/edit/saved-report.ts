import path from "node:path";

import type { FileMutationResult } from "#src/api/mutation-result.ts";
import { type SavedFile, savedLine } from "./saved-lines.ts";

/** What the agent gets after its edits: one line for each file, then the new problems. */
export function savedReport(results: readonly FileMutationResult[], cwd: string): string {
  const notices = results.flatMap((result) =>
    problemNotices(result).map((notice) => `${result.path ?? "edit"}: ${notice}`),
  );
  return [...savedLines(results, cwd), ...new Set(notices)].join("\n");
}

/** One line for each file, from its text before the first edit of the script to the last one. */
function savedLines(results: readonly FileMutationResult[], cwd: string): string[] {
  const files = new Map<string, SavedFile>();
  for (const { data, createdFiles } of results) {
    const source = data.path;
    if (source === undefined || data.afterContent === undefined) continue;
    const before = createdFiles.length > 0 ? null : (data.beforeContentMap?.[source] ?? null);
    const inside = source.startsWith(`${cwd}${path.sep}`);
    files.set(source, {
      path: inside ? path.relative(cwd, source) : source,
      before: files.has(source) ? (files.get(source)?.before ?? null) : before,
      after: data.afterContent,
    });
  }
  return [...files.values()].map(savedLine);
}

/** Feedback of hooks and checks, without diffs or file text. */
function problemNotices(result: FileMutationResult): string[] {
  const notices = new Set<string>();
  if (result.data.formatting?.status === "failed") notices.add("Formatting failed.");
  if (result.data.formatting?.status === "skipped-syntax")
    notices.add("Syntax diagnostics detected.");
  if (
    result.data.diffStatuses?.some(
      (status) =>
        status.origin === undefined &&
        (status.tone === "warning" || status.tone === "error") &&
        (status.formattingStatus === undefined ||
          status.formattingStatus !== result.data.formatting?.status),
    )
  )
    notices.add("Post-edit processing was interrupted or incomplete.");
  for (const status of result.data.diffStatuses ?? [])
    if (status.origin !== undefined) notices.add(status.text);
  return [...notices];
}
