const errorStart = "ERROR: ";

/**
 * Give `onLine` each line of ast-grep's stderr whole. `--inspect` writes one of its lines in
 * several pieces, and ast-grep can report an error from another thread between them:
 * `sg: entityERROR: …`, then `|file|a.ts: …` on the next line. An error line is written at once,
 * so what stands before it is the start of a line that a later one finishes.
 */
export function wholeStderrLines(onLine: (line: string) => void): (line: string) => void {
  let started = "";
  return (line) => {
    const error = line.indexOf(errorStart);
    if (error !== -1) {
      started += line.slice(0, error);
      onLine(line.slice(error));
      return;
    }
    onLine(started + line);
    started = "";
  };
}
