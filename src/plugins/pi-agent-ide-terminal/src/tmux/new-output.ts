import type { IBuffer, IMarker, Terminal } from "@xterm/headless";
import type { TerminalSession } from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

/** A line of the terminal that has new text. `from` is the place where the new text starts. */
interface NewLine {
  readonly index: number;
  readonly from: number;
  readonly text: string;
}

/** A typed line whose echo can still appear. */
interface TypedLine {
  /** What the last `send-keys` typed of this line. */
  readonly added: string;
  /** The complete line, which a shell can draw again after its prompt. */
  readonly full: string;
  /** The terminal can still show the typed text itself. */
  direct: boolean;
}

interface Reading {
  readonly lines: readonly NewLine[];
  readonly echoes: readonly Echo[];
}

interface Echo {
  readonly typed: TypedLine;
  /** The last line of the echo and the place after it. */
  readonly index: number;
  readonly end: number;
  readonly afterPrompt: boolean;
}

/** The end of the prompts of shells, REPLs and debuggers, such as `$`, `>>>` and `(Pdb)`. */
const PROMPT_END = /(?:[$#%>❯›»➜λ]|\.\.\.|^\([^()]+\))$/u;

/**
 * Knows which text of a terminal appeared since the last `send-keys` or the last found text.
 *
 * A program can draw its prompt again after each typed letter. The raw output then repeats the
 * prompt and the letters, but the lines of the screen do not. This class therefore compares lines.
 */
export class NewOutput {
  /** The first line that can still change. The lines before it are old. */
  #marker: IMarker | undefined;
  /** The old text of the lines from the marker on. */
  #seen: string[] = [];
  #typed: TypedLine[] = [];
  /** The text that waits for Enter. */
  #unfinished = "";
  /** The final lines, after the command ended and the screen lost its history. */
  #final: string[] | undefined;
  #alternate = false;

  constructor(private readonly screen: Terminal) {
    screen.parser.registerCsiHandler({ final: "J" }, (parameters) => {
      this.#cleared(Number(parameters[0] ?? 0));
      return false;
    });
    screen.parser.registerEscHandler({ final: "c" }, () => {
      this.#seen = [];
      return false;
    });
    screen.buffer.onBufferChange((buffer) => {
      // The normal screen comes back as it was, and the alternate one starts empty.
      this.#alternate = buffer.type === "alternate";
      if (this.#alternate) this.#mark(undefined, []);
      else this.#markAll();
    });
    this.#alternate = screen.buffer.active.type === "alternate";
  }

  /** All text until now is old. The echo of `input` will not count as new. */
  sent(input: string): void {
    this.#settle(this.#read().echoes);
    this.#markAll();
    const lines = input.split(/\r\n|[\r\n]/u).map(printable);
    const interrupted = /[\u0003\u0004\u0015]/u.test(input);
    const typed = lines.map((added, index) => ({
      added,
      full: index === 0 && !interrupted ? this.#unfinished + added : added,
      direct: true,
    }));
    this.#unfinished = typed.at(-1)?.full ?? "";
    this.#typed = [...this.#typed.slice(-20), ...typed.filter(({ added }) => added !== "")];
  }

  /** The new text, without the echo. */
  text(): string {
    return shown(
      this.#read()
        .lines.map(({ text }) => text)
        .join("\n"),
    );
  }

  /** Finds text in the new output. The text up to its end is then old. */
  find(pattern: RegExp): string | undefined {
    const { lines, echoes } = this.#read();
    const text = lines.map((line) => line.text).join("\n");
    // A program can fill a line with spaces, and a prompt can end with one.
    const match = pattern.exec(text) ?? pattern.exec(text.replaceAll(/ +$/gmu, ""));
    if (match === null) return undefined;
    const before = match.input.slice(0, match.index + match[0].length).split("\n");
    const last = lines[before.length - 1];
    if (last !== undefined) {
      this.#settle(echoes.filter(({ index }) => index <= last.index));
      this.#seenTo(last.index, last.from + (before.at(-1)?.length ?? 0));
    }
    return shown(text);
  }

  /** Keeps the lines, because the screen loses its history now. */
  finish(): void {
    this.#final ??= this.#lines();
  }

  /** These echoes are in the old text. */
  #settle(echoes: readonly Echo[]): void {
    for (const { typed } of echoes) typed.direct = false;
    const done = new Set(echoes.filter(({ afterPrompt }) => afterPrompt).map(({ typed }) => typed));
    this.#typed = this.#typed.filter((typed) => !done.has(typed));
  }

  #seenTo(index: number, end: number): void {
    const current = this.#lines();
    const line = (current[index] ?? "").slice(0, end);
    // A program changes any line of the alternate screen, so the other lines stay as they are.
    if (this.#alternate) this.#seen[index] = line;
    else this.#seen = [...current.slice(0, index), line, ...this.#seen.slice(index + 1)];
  }

  #read(): Reading {
    const lines = this.#lines();
    const echoes: Echo[] = [];
    const result: NewLine[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      const seen = this.#seen[index];
      if (line.trimEnd() === seen?.trimEnd()) continue;
      const old = [seen, seen?.trimEnd()].find(
        (text) => text !== undefined && line.startsWith(text),
      );
      const from = old?.length ?? 0;
      const echo = echoAt(lines, index, from, this.#typed, echoes);
      if (echo === undefined) {
        result.push({ index, from, text: line.slice(from) });
        continue;
      }
      echoes.push(echo);
      index = echo.index;
      const rest = (lines[index] ?? "").slice(echo.end);
      if (rest.trim() !== "") result.push({ index, from: echo.end, text: rest });
    }
    return { lines: result, echoes };
  }

  /** The lines that can change, without the empty lines below the last text. */
  #lines(): string[] {
    if (this.#final !== undefined) return this.#final;
    const { active } = this.screen.buffer;
    const lines = linesFrom(active, this.#first(), active.length);
    while (lines.at(-1)?.trim() === "") lines.pop();
    return lines;
  }

  #first(): number {
    return this.#alternate || this.#marker === undefined || this.#marker.isDisposed
      ? 0
      : this.#marker.line;
  }

  #markAll(): void {
    const { active } = this.screen.buffer;
    let top = active.baseY;
    while (top > 0 && active.getLine(top)?.isWrapped === true) top -= 1;
    // The alternate screen has no history, so its first line never moves.
    const marker = this.#alternate
      ? undefined
      : this.screen.registerMarker(top - active.baseY - active.cursorY);
    this.#mark(marker, linesFrom(active, marker?.line ?? 0, active.length));
  }

  #mark(marker: IMarker | undefined, seen: string[]): void {
    const old = this.#marker;
    this.#marker = marker;
    this.#seen = seen;
    old?.dispose();
    // The history has a limit. Without the marked line, all text in it is new.
    marker?.onDispose(() => {
      if (this.#marker === marker) this.#mark(undefined, []);
    });
  }

  /** The erased lines are empty. The same text in them is new again. */
  #cleared(mode: number): void {
    const { active } = this.screen.buffer;
    const home = active.cursorX === 0 && active.cursorY === 0;
    if (mode === 1 || mode === 3) return;
    const keep =
      mode === 0 && !home
        ? // A program that draws its prompt again erases the line of the prompt too.
          linesFrom(active, this.#first(), active.baseY + active.cursorY + 1).length
        : linesFrom(active, this.#first(), active.baseY).length;
    this.#seen.length = Math.min(this.#seen.length, keep);
  }
}

/** The new output of a session. It stays with the session, also after a reload of Pi. */
export function newOutputOf(session: TerminalSession): NewOutput {
  return (session.newOutput ??= new NewOutput(session.screen));
}

/** The echo of typed text that starts at a line. Each echo counts once. */
function echoAt(
  lines: readonly string[],
  index: number,
  from: number,
  typedLines: readonly TypedLine[],
  earlier: readonly Echo[],
): Echo | undefined {
  const line = lines[index] ?? "";
  const lineEnd = (place: { readonly index: number; readonly end: number }): boolean =>
    place.end === (lines[place.index] ?? "").trimEnd().length;
  for (const typed of typedLines) {
    const echoes = earlier.filter((echo) => echo.typed === typed);
    if (echoes.some(({ afterPrompt }) => afterPrompt)) continue;
    if (typed.direct && echoes.length === 0) {
      const place = after(lines, index, from, typed.added);
      // Behind the old prompt, a program can also print its answer directly after the echo.
      if (place !== undefined && (from > 0 || lineEnd(place)))
        return { typed, ...place, afterPrompt: PROMPT_END.test(line.slice(0, from).trimEnd()) };
    }
    for (const space of line.matchAll(/\s+/gu)) {
      if (space.index + space[0].length < from || !PROMPT_END.test(line.slice(0, space.index)))
        continue;
      const place = after(lines, index, space.index, typed.full);
      if (place !== undefined && lineEnd(place)) return { typed, ...place, afterPrompt: true };
    }
  }
  return undefined;
}

/** Follows `text` through the lines without white space, because a program breaks long lines. */
function after(
  lines: readonly string[],
  index: number,
  from: number,
  text: string,
): { readonly index: number; readonly end: number } | undefined {
  const wanted = text.replaceAll(/\s/gu, "");
  if (wanted === "") return undefined;
  let matched = 0;
  for (let row = index; row < lines.length; row += 1) {
    const line = lines[row] ?? "";
    for (let column = row === index ? from : 0; column < line.length; column += 1) {
      const char = line.charAt(column);
      if (/\s/u.test(char)) continue;
      if (char !== wanted.charAt(matched)) return undefined;
      matched += 1;
      if (matched === wanted.length) return { index: row, end: column + 1 };
    }
  }
  return undefined;
}

function shown(text: string): string {
  return text.replaceAll(/ +$/gmu, "").replace(/^\n+/u, "");
}

/** Keys such as Escape and the arrows have no text. */
function printable(text: string): string {
  // oxlint-disable-next-line no-control-regex -- Keys are control sequences.
  return text.replaceAll(
    /\u001b(?:\[[\d;]*[A-Za-z~]|O[A-Z]|.)?|[\u0000-\u0008\u000b-\u001f\u007f]/gu,
    "",
  );
}

/** The lines of the buffer from a row up to another one. A wrapped line is one line. */
export function linesFrom(buffer: IBuffer, start: number, end: number): string[] {
  const lines: string[] = [];
  for (let row = start; row < end; row += 1) {
    const line = buffer.getLine(row);
    if (line === undefined) continue;
    const wrapped = buffer.getLine(row + 1)?.isWrapped === true && row + 1 < end;
    const text = line.translateToString(!wrapped);
    if (line.isWrapped && lines.length > 0) lines.push((lines.pop() ?? "") + text);
    else lines.push(text);
  }
  return lines;
}
