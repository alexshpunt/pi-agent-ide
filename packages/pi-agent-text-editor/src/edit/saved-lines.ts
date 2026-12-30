import { structuredPatch } from "diff";

import { enclosingLines } from "./enclosing-lines.ts";

const maxShownPlaces = 5;
const diffTimeoutMs = 200;
const maxLineLength = 200;
/** A longer block of added or removed lines shows only its two ends. */
const maxBlockLines = 8;
const shownBlockEnd = 3;

/** The text of one file before and after a script. `before` is null for a new file. */
export interface SavedFile {
  readonly path: string;
  readonly before: string | null;
  readonly after: string;
}

/** What to tell about a saved file: one line, and the text of the changed places. */
export interface SavedLines {
  /** Such as `src/a.ts:12,40 saved, +2 -1`. */
  readonly summary: string;
  /** Empty for a new file, whose text the agent just wrote, and for texts that differ too much. */
  readonly places: readonly (readonly string[])[];
}

type Sign = " " | "+" | "-";

interface DiffLine {
  readonly sign: Sign;
  readonly text: string;
  /** The line in the new text. A removed line has the number of the line that follows it. */
  readonly number: number;
}

export function savedLines({ path, before, after }: SavedFile): SavedLines {
  if (before === null) return { summary: `${path} saved, +${linesOf(after).length}`, places: [] };
  if (before === after) return { summary: `${path}: nothing changed`, places: [] };
  const hunks = hunksBetween(before, after);
  if (hunks === undefined) {
    const { start, added, removed } = changedBlock(linesOf(before), linesOf(after));
    return { summary: `${path}:${start} saved, +${added} -${removed}`, places: [] };
  }
  const lines = hunks.flat();
  const starts = hunks.flatMap(startsOfChanges);
  const shown = starts.slice(0, maxShownPlaces).join(",");
  const more = starts.length > maxShownPlaces ? ",…" : "";
  return {
    summary: `${path}:${shown}${more} saved, +${count(lines, "+")} -${count(lines, "-")}`,
    places: placesOf(hunks, after.split("\n")),
  };
}

/** The changes with one line around each. Undefined when an exact comparison takes too long. */
function hunksBetween(before: string, after: string): DiffLine[][] | undefined {
  const patch = structuredPatch("", "", before, after, undefined, undefined, {
    context: 1,
    timeout: diffTimeoutMs,
  });
  return patch?.hunks.map(({ newStart, lines }) => {
    let number = Math.max(newStart, 1);
    // The other lines are notes about a missing line break at the end.
    return lines
      .filter((line) => /^[ +-]/u.test(line))
      .map((line) => {
        const sign = line[0] as Sign;
        return { sign, text: line.slice(1), number: sign === "-" ? number : number++ };
      });
  });
}

function startsOfChanges(hunk: readonly DiffLine[]): number[] {
  return hunk.flatMap(({ sign, number }, index) =>
    sign !== " " && (hunk[index - 1]?.sign ?? " ") === " " ? [number] : [],
  );
}

function count(lines: readonly DiffLine[], sign: Sign): number {
  return lines.filter((line) => line.sign === sign).length;
}

/**
 * The text of the first places. The lines that enclose a place come first: they tell the agent
 * which function it changed.
 */
function placesOf(hunks: readonly DiffLine[][], after: readonly string[]): string[][] {
  let lastShown = 0;
  return hunks.slice(0, maxShownPlaces).map((hunk) => {
    const first = hunk[0]?.number ?? 1;
    const changed =
      hunk.find(({ sign, text }) => sign === "+" && text.trim() !== "") ??
      hunk.find(({ sign }) => sign !== " ");
    const enclosing = enclosingLines(after, changed?.number ?? first)
      .filter((number) => number > lastShown && number < first)
      .map((number): DiffLine => ({ sign: " ", text: after[number - 1] ?? "", number }));
    lastShown = hunk.at(-1)?.number ?? lastShown;
    return [...enclosing.map(shownLine), ...blocksOf(hunk).flatMap(shownBlock)];
  });
}

/** Neighbors with the same sign. */
function blocksOf(hunk: readonly DiffLine[]): DiffLine[][] {
  const blocks: DiffLine[][] = [];
  for (const line of hunk) {
    const block = blocks.at(-1);
    if (block?.[0]?.sign === line.sign) block.push(line);
    else blocks.push([line]);
  }
  return blocks;
}

function shownBlock(block: readonly DiffLine[]): string[] {
  if (block.length <= maxBlockLines) return block.map(shownLine);
  const hidden = block.length - 2 * shownBlockEnd;
  return [
    ...block.slice(0, shownBlockEnd).map(shownLine),
    `${block[0]?.sign} … ${hidden} lines …`,
    ...block.slice(-shownBlockEnd).map(shownLine),
  ];
}

/** A removed line has no number: it is not in the file any more. */
function shownLine({ sign, text, number }: DiffLine): string {
  const cut = text.length > maxLineLength ? `${text.slice(0, maxLineLength)}…` : text;
  const place = sign === "-" ? " ".repeat(String(number).length) : number;
  return `${sign}${place} ${cut.replace(/\r$/u, "")}`;
}

/** For texts that differ too much for an exact comparison: all between the equal ends. */
function changedBlock(before: readonly string[], after: readonly string[]) {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < shorter - start && before.at(-1 - end) === after.at(-1 - end)) end += 1;
  return {
    start: start + 1,
    added: after.length - start - end,
    removed: before.length - start - end,
  };
}

function linesOf(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\n$/u, "").split("\n");
}
