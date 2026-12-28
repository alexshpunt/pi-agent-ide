/** The words of a query. Letter case does not matter. */
export function wordsOf(query: string): readonly string[] {
  return query.toLowerCase().split(/\s+/u).filter(Boolean);
}

export function containsWords(text: string, words: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return words.every((word) => lower.includes(word));
}

/** The lines of a text as `<address>:<line>:<text>`, the form of `rg`. Empty for an empty text. */
export function addressLines(address: string, text: string): string {
  if (text === "") return "";
  const lines = text.replace(/\r?\n$/u, "").split(/\r?\n/u);
  return lines.map((line, index) => `${address}:${index + 1}:${line}\n`).join("");
}
