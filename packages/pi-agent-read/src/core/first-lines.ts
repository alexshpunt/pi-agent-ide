const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024;

/** The complete lines from the start of a text that fit into one answer for the model. */
export function firstLines(text: string): {
  readonly content: string;
  readonly shown: number;
  readonly total: number;
} {
  const lines = text.split("\n");
  // The end of the last line does not start a new one.
  const total = text.endsWith("\n") ? lines.length - 1 : lines.length;
  if (total <= MAX_LINES && Buffer.byteLength(text) <= MAX_BYTES)
    return { content: text, shown: total, total };
  let shown = 0;
  for (let bytes = 0; shown < Math.min(total, MAX_LINES); shown += 1) {
    bytes += Buffer.byteLength(lines[shown] ?? "") + (shown > 0 ? 1 : 0);
    if (bytes > MAX_BYTES) break;
  }
  return { content: lines.slice(0, shown).join("\n"), shown, total };
}
