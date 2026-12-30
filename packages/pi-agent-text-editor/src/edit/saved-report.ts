import path from "node:path";

import type { SavedChange } from "#src/api/mutation-result.ts";
import { type SavedFile, savedLines } from "./saved-lines.ts";

/** All files of one script together. A rename in many files must not fill the context. */
const maxPlaceLines = 100;

/** One line for each file, then the new problems. */
export function savedReport(results: readonly SavedChange[], cwd: string): string {
  const summaries = savedFiles(results, cwd).map((file) => savedLines(file).summary);
  return [...summaries, ...problemsOf(results)].join("\n");
}

/**
 * What the agent gets after its script: each file with the text of its changed places. Without the
 * text it cannot see that its function changed a wrong place.
 */
export function savedReportWithText(results: readonly SavedChange[], cwd: string): string {
  let room = maxPlaceLines;
  const files = savedFiles(results, cwd).flatMap((file) => {
    const { summary, places } = savedLines(file);
    const shown = places.flat();
    if (shown.length > room) return [summary];
    room -= shown.length;
    return [summary, ...shown];
  });
  return [...files, ...problemsOf(results)].join("\n");
}

function problemsOf(results: readonly SavedChange[]): string[] {
  const notices = results.flatMap((result) =>
    problemNotices(result).map((notice) => `${result.path}: ${notice}`),
  );
  return [...new Set(notices)];
}

/** Each file from its text before the first edit of the script to the last one. */
function savedFiles(results: readonly SavedChange[], cwd: string): SavedFile[] {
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
  return [...files.values()];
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
