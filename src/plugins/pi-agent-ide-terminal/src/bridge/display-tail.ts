/** Characters of recent output that can contribute to the two-line tail. */
const TAIL_WINDOW = 4096;

/**
 * The last non-empty display lines of plain terminal output.
 *
 * The output keeps `\r`, `\b` and `\t` from the terminal. A carriage return starts overwriting
 * the line, a backspace removes the previous character and a tab becomes spaces, so a progress
 * bar shows its latest state instead of every step.
 */
export function displayTail(output: string, count: number, maxLine: number): readonly string[] {
  const window = output.length > TAIL_WINDOW ? output.slice(-TAIL_WINDOW) : output;
  const lines: string[] = [];
  const rows = window.split("\n");
  // The first row of a cut window can start mid-line; the caller never shows more than the tail.
  for (let index = rows.length - 1; index >= 0 && lines.length < count; index -= 1) {
    const text = renderRow(rows[index] ?? "").trimEnd();
    if (text.length === 0) continue;
    lines.unshift(clip(text, maxLine));
  }
  return lines;
}

function renderRow(row: string): string {
  const cells: (string | undefined)[] = [];
  let column = 0;
  for (const char of row) {
    if (char === "\r") {
      column = 0;
    } else if (char === "\b") {
      column = Math.max(0, column - 1);
    } else if (char === "\t") {
      const width = 4 - (column % 4);
      for (let step = 0; step < width; step += 1) cells[column++] = " ";
    } else if (char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f) {
      continue;
    } else {
      cells[column++] = char;
    }
  }
  return Array.from(cells, (cell) => cell ?? " ").join("");
}

/** Cut at a code point boundary, never inside a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut =
    text.charCodeAt(max - 1) >= 0xd800 && text.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, cut - 1)}…`;
}
