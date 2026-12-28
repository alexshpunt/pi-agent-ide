/** The words after `?query=`, empty when there are none, and undefined for another address. */
export function queryOf(rest: string): string | undefined {
  if (!rest.startsWith("?query=")) return undefined;
  const written = rest.slice("?query=".length);
  try {
    return decodeURIComponent(written).trim();
  } catch {
    // Ordinary text with a percent sign.
    return written.trim();
  }
}

/** The words of a query. Letter case does not matter. */
export function wordsOf(query: string): readonly string[] {
  return query.toLowerCase().split(/\s+/u).filter(Boolean);
}

/** The lines of a text as `<address>:<line>:<text>`, the form of `rg`. Empty for an empty text. */
export function addressLines(address: string, text: string): string {
  if (text === "") return "";
  const lines = text.replace(/\r?\n$/u, "").split(/\r?\n/u);
  return lines.map((line, index) => `${address}:${index + 1}:${line}\n`).join("");
}
