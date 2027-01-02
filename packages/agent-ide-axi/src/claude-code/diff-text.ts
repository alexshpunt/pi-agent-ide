import { structuredPatch } from "diff";

/** One file before and after a script. `before` is null for a new file. */
export interface ChangedFile {
  readonly path: string;
  readonly before: string | null;
  readonly after: string;
}

const CONTEXT_LINES = 1;
/** Claude Code replaces a message of more than 10,000 characters with the path of a file. */
const MAX_LINES = 60;
const MAX_LINE_CHARACTERS = 140;
const DIFF_TIMEOUT_MS = 200;
/** The places of a file are not next to each other. */
const GAP = "⋮";

const COLORS = { "+": 32, "-": 31 } as const;

/** A diff for a terminal, in the colors of the terminal. Gives an empty text without changes. */
export function diffText(files: readonly ChangedFile[]): string {
  const changed = files.filter(({ before, after }) => before !== after);
  const lines = changed.flatMap(fileLines);
  const hidden = lines.length - MAX_LINES;
  const shown = hidden > 0 ? [...lines.slice(0, MAX_LINES), `… ${hidden} more lines`] : lines;
  return shown.join("\n");
}

function fileLines({ path, before, after }: ChangedFile): string[] {
  const patch = structuredPatch("", "", before ?? "", after, undefined, undefined, {
    context: CONTEXT_LINES,
    timeout: DIFF_TIMEOUT_MS,
  });
  // The texts differ too much for an exact comparison.
  if (patch === undefined) return [`${path}  rewritten`];
  const all = patch.hunks.flatMap(({ lines }) => lines);
  const count = (sign: string) => all.filter((line) => line.startsWith(sign)).length;
  const last = patch.hunks.at(-1);
  const width = String(last === undefined ? 0 : last.newStart + last.newLines).length;
  const counts = before === null ? `new, +${count("+")}` : `+${count("+")} -${count("-")}`;
  return [
    `${path}  ${counts}`,
    ...patch.hunks.flatMap((hunk, index) => [
      ...(index === 0 ? [] : [`${" ".repeat(width)} ${GAP}`]),
      ...hunkLines(hunk, width),
    ]),
  ];
}

function hunkLines(
  hunk: { readonly oldStart: number; readonly newStart: number; readonly lines: readonly string[] },
  width: number,
): string[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  const shown: string[] = [];
  for (const line of hunk.lines) {
    const sign = line.slice(0, 1);
    // A note that the file has no line end.
    if (sign === "\\") continue;
    const number = sign === "-" ? oldLine : newLine;
    if (sign !== "+") oldLine += 1;
    if (sign !== "-") newLine += 1;
    const text = `${String(number).padStart(width)} ${sign} ${visible(line.slice(1))}`.trimEnd();
    shown.push(sign === "+" || sign === "-" ? `\u001B[${COLORS[sign]}m${text}\u001B[39m` : text);
  }
  return shown;
}

/** The text of a file must not control the terminal. */
function visible(line: string): string {
  const text = line.replaceAll("\t", "  ").replaceAll(/\p{Cc}/gu, "·");
  return text.length > MAX_LINE_CHARACTERS ? `${text.slice(0, MAX_LINE_CHARACTERS)}…` : text;
}
