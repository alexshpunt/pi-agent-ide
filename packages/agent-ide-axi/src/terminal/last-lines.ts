export interface LastLines {
  readonly content: string;
  readonly truncated: boolean;
  /** Which limit the text reached first. */
  readonly limit: "lines" | "bytes";
  readonly shown: number;
  readonly total: number;
}

/** The complete lines from the end of a text within both limits, or the end of a longer last line. */
export function lastLines(text: string, maxLines: number, maxBytes: number): LastLines {
  const lines = text.split("\n");
  // The end of the last line does not start a new one.
  if (text.endsWith("\n")) lines.pop();
  const total = text === "" ? 0 : lines.length;
  if (total <= maxLines && Buffer.byteLength(text) <= maxBytes)
    return { content: text, truncated: false, limit: "lines", shown: total, total };
  let shown = 0;
  for (let bytes = 0; shown < Math.min(total, maxLines); shown += 1) {
    bytes += Buffer.byteLength(lines[total - 1 - shown] ?? "") + (shown > 0 ? 1 : 0);
    if (bytes > maxBytes) {
      const content =
        shown === 0 ? endOf(lines[total - 1] ?? "", maxBytes) : lines.slice(-shown).join("\n");
      return { content, truncated: true, limit: "bytes", shown: Math.max(shown, 1), total };
    }
  }
  return { content: lines.slice(-shown).join("\n"), truncated: true, limit: "lines", shown, total };
}

/** The end of a text without a broken character. */
function endOf(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  let start = bytes.length - maxBytes;
  while (((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return bytes.toString("utf8", start);
}
