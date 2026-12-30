/** Lines that close a block, comments, directives of a preprocessor and labels such as `public:`. */
const notAHeader = /^(?:[)\]}#*]|\/[/*]|(?:public|private|protected)\s*:)/u;

/**
 * The numbers of the lines that enclose a line, from the outside in, such as the header of its
 * class and of its function. Only the indentation counts, so it works in each language and also in
 * a file with errors.
 */
export function enclosingLines(lines: readonly string[], number: number): number[] {
  const enclosing: number[] = [];
  let start = number - 1;
  while (start < lines.length && isBlank(lines[start])) start += 1;
  let indentation = indentationOf(lines[start] ?? "");
  for (let index = number - 2; index >= 0 && indentation > 0; index -= 1) {
    const line = lines[index] ?? "";
    if (isBlank(line) || indentationOf(line) >= indentation) continue;
    const text = line.trim();
    if (notAHeader.test(text) || !/[\p{L}_$]/u.test(text)) continue;
    enclosing.unshift(index + 1);
    indentation = indentationOf(line);
  }
  return enclosing;
}

function isBlank(line: string | undefined): boolean {
  return line !== undefined && line.trim() === "";
}

function indentationOf(line: string): number {
  return line.length - line.trimStart().length;
}
