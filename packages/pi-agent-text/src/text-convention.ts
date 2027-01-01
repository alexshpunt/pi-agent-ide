const BOM = "\uFEFF";

/** How a file stores text that a script sees without a BOM and with `\n` line endings. */
export interface TextConvention {
  /** The text for the script. */
  open(stored: string): string;
  /** The text for the file. */
  save(text: string): string;
}

/** A file that mixes line endings keeps them visible: hiding them would lose which line has which. */
export function textConvention(stored: string): TextConvention {
  const bom = stored.startsWith(BOM) ? BOM : "";
  const crlf = /\r\n/u.test(stored) && !/(?<!\r)\n|\r(?!\n)/u.test(stored);
  return {
    open: (text) => (crlf ? text.replaceAll("\r\n", "\n") : text).slice(bom.length),
    save: (text) => bom + (crlf ? text.replaceAll(/\r?\n/gu, "\r\n") : text),
  };
}
