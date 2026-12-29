import type { Terminal } from "@xterm/headless";

/** The rows of a terminal, with its history first. */
export interface TerminalRows {
  readonly rows: readonly { readonly text: string; readonly continues: boolean }[];
  /** Rows above the screen. A program cannot change them any more. */
  readonly history: number;
  readonly cursor: number;
}

export interface MissedOutput {
  readonly text: string;
  /** The first rows do not follow the known ones: some output between them is gone. */
  readonly gap: boolean;
}

export function terminalRows(screen: Terminal): TerminalRows {
  const buffer = screen.buffer.active;
  const cursor = buffer.baseY + buffer.cursorY;
  const rows: { text: string; continues: boolean }[] = [];
  for (let index = 0; index < buffer.length; index++) {
    const line = buffer.getLine(index);
    // Core paints a wrapped line of the history as rows with line ends, so a full row also continues.
    const continues =
      buffer.getLine(index + 1)?.isWrapped === true ||
      (line
        ?.getCell(screen.cols - 1)
        ?.getChars()
        .trim() ?? "") !== "";
    rows.push({ text: line?.translateToString(true) ?? "", continues });
  }
  while (rows.length > cursor + 1 && rows.at(-1)?.text === "") rows.pop();
  return { rows, history: buffer.baseY, cursor };
}

export function rowsText(rows: TerminalRows["rows"]): string {
  return rows
    .map(({ text, continues }, index) =>
      index === rows.length - 1 ? text : continues ? text : `${text}\n`,
    )
    .join("");
}

/** The text that a terminal printed between two looks at it, for the end of its plain output. */
export function missedOutput(before: TerminalRows, after: TerminalRows): MissedOutput {
  const shift = scrolledOff(before, after);
  if (shift === undefined) return { text: rowsText(after.rows), gap: true };
  const known = before.rows.slice(shift);
  let same = 0;
  while (
    same < known.length &&
    same < after.rows.length &&
    known[same]?.text === after.rows[same]?.text
  )
    same++;
  const cursor = before.cursor - shift;
  if (same === known.length && same === after.rows.length && cursor === after.cursor)
    return { text: "", gap: false };
  const row = known[cursor]?.text ?? "";
  // The program went on behind the cursor, which is what a program without a screen of its own does.
  if (same >= cursor && after.rows[cursor]?.text.startsWith(row))
    return { text: rowsText(after.rows.slice(cursor)).slice(row.length), gap: false };
  return { text: `\n${rowsText(after.rows.slice(same))}`, gap: false };
}

/** How many known rows left the kept history, or undefined if none of the known history is left. */
function scrolledOff(before: TerminalRows, after: TerminalRows): number | undefined {
  if (before.history === 0) return 0;
  for (let shift = 0; shift < before.history; shift++) {
    let index = shift;
    while (index < before.history && before.rows[index]?.text === after.rows[index - shift]?.text)
      index++;
    if (index === before.history) return shift;
  }
  return undefined;
}
