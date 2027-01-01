import { structuredPatch } from "diff";

const maxShownPlaces = 5;
const diffTimeoutMs = 200;

/** The text of one file before and after a script. `before` is null for a new file. */
export interface SavedFile {
  readonly path: string;
  readonly before: string | null;
  readonly after: string;
}

/** One line about a saved file, such as `src/a.ts:12,40 saved, +2 -1`. */
export function savedLine({ path, before, after }: SavedFile): string {
  if (before === null) return `${path} saved, +${linesOf(after).length}`;
  if (before === after) return `${path}: nothing changed`;
  const { places, added, removed } = changeBetween(before, after);
  const shown = places.slice(0, maxShownPlaces).join(",");
  return `${path}:${shown}${places.length > maxShownPlaces ? ",…" : ""} saved, +${added} -${removed}`;
}

function changeBetween(before: string, after: string) {
  const patch = structuredPatch("", "", before, after, undefined, undefined, {
    context: 0,
    timeout: diffTimeoutMs,
  });
  if (patch === undefined) return changedBlock(linesOf(before), linesOf(after));
  const lines = patch.hunks.flatMap((hunk) => hunk.lines);
  return {
    places: patch.hunks.map(({ newStart }) => Math.max(newStart, 1)),
    added: lines.filter((line) => line.startsWith("+")).length,
    removed: lines.filter((line) => line.startsWith("-")).length,
  };
}

/** For texts that differ too much for an exact comparison: all between the equal ends. */
function changedBlock(before: readonly string[], after: readonly string[]) {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < shorter - start && before.at(-1 - end) === after.at(-1 - end)) end += 1;
  return {
    places: [start + 1],
    added: after.length - start - end,
    removed: before.length - start - end,
  };
}

function linesOf(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\n$/u, "").split("\n");
}
