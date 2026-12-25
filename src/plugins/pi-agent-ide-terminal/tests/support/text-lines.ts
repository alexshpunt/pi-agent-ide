/**
 * Synthetic output lines for the bridge tests. The programs that print them run under `node`
 * inside the terminal being tested, and the tests import the same functions to rebuild the
 * expected text. Keep this file free of syntax that Node's type stripping cannot run.
 */

const TOKENS = [
  "日本語のテキストと漢字",
  "😀🎉🚀𝔘𝔫𝔦",
  "👨‍👩‍👧‍👦",
  "🏳️‍🌈",
  "e\u0301n\u0303a\u0308",
  "Привет, мир",
  "ünïcödé ŋ ß",
  "한국어 텍스트",
];

/** One line of mixed multi-byte text; `index` shifts the byte offsets so boundaries move. */
export function unicodeLine(index: number): string {
  let line = `L${index}:`;
  const count = 1 + (index % 11);
  for (let step = 0; step < count; step += 1) {
    line += (TOKENS[(index + step * 3) % TOKENS.length] ?? "") + (step % 2 === 0 ? " " : "");
  }
  return `${line}|${"x".repeat(index % 7)}\n`;
}

export function unicodeText(lines: number): string {
  let text = "";
  for (let index = 0; index < lines; index += 1) text += unicodeLine(index);
  return text;
}

/** A numbered 64-byte ASCII line, for output of megabytes. */
export function numberedLine(index: number): string {
  const head = `N${String(index).padStart(8, "0")} `;
  const body = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(2).slice(index % 5, (index % 5) + 54);
  return `${head}${body}\n`;
}

export function numberedText(lines: number): string {
  let text = "";
  for (let index = 0; index < lines; index += 1) text += numberedLine(index);
  return text;
}
