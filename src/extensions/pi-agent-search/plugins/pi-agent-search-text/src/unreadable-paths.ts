import { access, constants, open, opendir, stat } from "node:fs/promises";
import { getSystemErrorMap } from "node:util";

import { mergeUnreadablePaths, type PathReport, type UnreadablePaths } from "#src/ripgrep.ts";
import { describePathReport } from "#src/search-result.ts";

export {
  mergeUnreadablePaths,
  readEveryRequestedPath,
  type PathReport,
  type UnreadablePaths,
} from "#src/ripgrep.ts";
export { unreadableNotice } from "#src/search-result.ts";

/** A path that could not be read, with the reason of the failed file system call. */
export function pathReport(source: string, failure: unknown): PathReport {
  const { code, errno } = failure as NodeJS.ErrnoException;
  const reason = errno === undefined ? undefined : getSystemErrorMap().get(errno)?.[1];
  return {
    path: source,
    error: code === undefined ? String(failure) : `${reason ?? "cannot be read"} (${code})`,
  };
}

/**
 * Split the local paths a caller asked to search into those that can be read and a report of the
 * others. A search that could read none of them fails, so it never reads as one without matches.
 * `needs` says what the search takes from a requested file: its content, which a file closed to
 * this user cannot give, or only its name.
 */
export async function readableRoots(
  roots: readonly string[],
  resolve: (root: string) => string,
  cwd: string,
  needs: "content" | "name",
): Promise<{ readonly roots: string[]; readonly unreadable?: UnreadablePaths }> {
  const readable: string[] = [];
  let unreadable: UnreadablePaths | undefined;
  for (const root of roots) {
    // A resource owner reads its own paths.
    if (root.includes("://")) {
      readable.push(root);
      continue;
    }
    const target = resolve(root);
    try {
      await openAsSearched(target, needs);
      readable.push(root);
    } catch (error) {
      const report = pathReport(target, error);
      unreadable = mergeUnreadablePaths(unreadable, {
        count: 1,
        first: report,
        requested: [report],
      });
    }
  }
  if (readable.length === 0 && unreadable?.requested !== undefined) {
    const reports = unreadable.requested.map((report) => describePathReport(report, cwd));
    throw new Error(`Could not read ${reports.join("; ")}. Nothing was searched.`);
  }
  return { roots: readable, ...(unreadable === undefined ? {} : { unreadable }) };
}

/** Open a requested path, because `access` passes one that a Windows ACL closes. */
async function openAsSearched(target: string, needs: "content" | "name"): Promise<void> {
  if ((await stat(target)).isDirectory()) {
    await access(target, constants.X_OK);
    await (await opendir(target)).close();
  } else if (needs === "content") {
    // Non-blocking, so a pipe with no writer cannot stall the search.
    await (await open(target, constants.O_RDONLY | constants.O_NONBLOCK)).close();
  }
}
