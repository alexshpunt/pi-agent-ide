import type { Host } from "agent-ide-host";

import { NOTICE_OUTPUT_CHARS } from "./output-limits.ts";
import type { TerminalSession } from "./types.ts";

/** Lines that come together are one message. */
const COLLECT_MS = 500;
/** A command that prints such lines all the time gives messages at longer and longer intervals. */
const SHORTEST_GAP_MS = 5_000;
const LONGEST_GAP_MS = 5 * 60_000;

/** The lines that the agent waits for. The session keeps it, so it goes on after a reload of Pi. */
export interface OutputWatch {
  readonly text: string;
  readonly pattern: RegExp;
  /** The output before this place is done. It counts from the start of the command. */
  place: number;
  /** The lines that the agent does not have yet, and the end of their text. */
  count: number;
  lines: string;
  sentAt: number;
  gapMs: number;
}

/** Wakes the agent when a background command prints a line that it asked for. */
export class OutputWatches {
  readonly #timers = new Map<TerminalSession, ReturnType<typeof setTimeout>>();

  constructor(private readonly host: Pick<Host, "sendMessage">) {}

  /** Begins with the output that the agent does not know yet. A session has one watch at most. */
  start(session: TerminalSession, text: string, pattern: RegExp): void {
    this.stop(session);
    session.watch = {
      text,
      pattern,
      place: session.knownOutputEnd ?? 0,
      count: 0,
      lines: "",
      sentAt: -Infinity,
      gapMs: SHORTEST_GAP_MS,
    };
    this.outputCame(session);
  }

  stop(session: TerminalSession): void {
    this.#clearTimer(session);
    delete session.watch;
  }

  outputCame(session: TerminalSession): void {
    const { watch } = session;
    if (watch === undefined) return;
    const last = readLines(session, watch);
    if (this.#timers.has(session) || (watch.count === 0 && !watch.pattern.test(last))) return;
    const wait = Math.max(COLLECT_MS, watch.sentAt + watch.gapMs - Date.now());
    this.#timers.set(
      session,
      setTimeout(() => {
        this.#timers.delete(session);
        this.#send(session, watch);
      }, wait),
    );
  }

  /** The last lines do not wait, so they come before the message about the end. */
  ended(session: TerminalSession): void {
    const { watch } = session;
    if (watch === undefined) return;
    this.stop(session);
    readLines(session, watch);
    this.#send(session, watch);
  }

  dispose(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  #send(session: TerminalSession, watch: OutputWatch): void {
    takeLastLine(session, watch);
    const { count, lines, text } = watch;
    if (count === 0) return;
    const now = Date.now();
    const isChatty = now - watch.sentAt <= watch.gapMs + COLLECT_MS;
    watch.gapMs = isChatty ? Math.min(watch.gapMs * 2, LONGEST_GAP_MS) : SHORTEST_GAP_MS;
    watch.sentAt = now;
    watch.count = 0;
    watch.lines = "";
    // Without this, a narrower text would give the same lines again.
    session.knownOutputEnd = Math.max(session.knownOutputEnd ?? 0, watch.place);
    const isCut = lines.length > NOTICE_OUTPUT_CHARS;
    const { source } = session;
    const heading = `Session ${source} printed ${count === 1 ? "a line" : `${count} lines`} with ${JSON.stringify(text)}${isCut ? `, here the last ${NOTICE_OUTPUT_CHARS} characters` : ""}:`;
    const rest = isCut
      ? [`tmux("capture-pane -t ${source} -S -") returns the complete output.`]
      : [];
    if (isChatty && session.watch === watch)
      rest.push(
        `The next message comes after ${watch.gapMs / 1_000} seconds or later. A narrower text gives fewer messages, and tmux("wake-on-text -t ${source}") ends them.`,
      );
    this.host.sendMessage(
      {
        customType: "terminal-text",
        display: true,
        content: [heading, lines.slice(-NOTICE_OUTPUT_CHARS), ...rest].join("\n"),
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
  }

  #clearTimer(session: TerminalSession): void {
    clearTimeout(this.#timers.get(session));
    this.#timers.delete(session);
  }
}

/** The place after the last character of the output. */
export function outputEnd({ outputStart, output }: TerminalSession): number {
  return outputStart + output.length;
}

/** Takes the complete lines and returns the rest. A program redraws a line with a CR. */
function readLines(session: TerminalSession, watch: OutputWatch): string {
  const fresh = freshOutput(session, watch);
  const end = Math.max(fresh.lastIndexOf("\n"), fresh.lastIndexOf("\r")) + 1;
  for (const line of fresh.slice(0, end).split(/[\r\n]+/u)) take(watch, line);
  watch.place = outputEnd(session) - (fresh.length - end);
  return fresh.slice(end).trimEnd();
}

/** A prompt has no line end. A line without a match can still get one, so it stays. */
function takeLastLine(session: TerminalSession, watch: OutputWatch): void {
  if (take(watch, freshOutput(session, watch))) watch.place = outputEnd(session);
}

function freshOutput({ output, outputStart }: TerminalSession, { place }: OutputWatch): string {
  return output.slice(Math.max(0, place - outputStart));
}

function take(watch: OutputWatch, text: string): boolean {
  const line = text.trimEnd();
  if (line === "" || !watch.pattern.test(line)) return false;
  watch.count += 1;
  // One more character than a message has tells that something is missing.
  watch.lines = (watch.lines === "" ? line : `${watch.lines}\n${line}`).slice(
    -NOTICE_OUTPUT_CHARS - 1,
  );
  return true;
}
