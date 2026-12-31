import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { OutputWatches } from "#src/terminal/output-watches.ts";
import type { TerminalSession } from "#src/terminal/types.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** A session that prints what the test gives it, with a limit for the output that it keeps. */
function watched(pattern: RegExp, keeps = Infinity) {
  const messages: string[] = [];
  const watches = new OutputWatches({ sendMessage: ({ content }) => messages.push(content) });
  const session = { source: "7", output: "", outputStart: 0 } as TerminalSession;
  watches.start(session, pattern.source, pattern);
  const print = (text: string): void => {
    session.output += text;
    const removed = Math.max(0, session.output.length - keeps);
    session.output = session.output.slice(removed);
    session.outputStart += removed;
    watches.outputCame(session);
  };
  return { messages, watches, session, print };
}

test("lines that come together are one message, and other lines give none", () => {
  const { messages, print } = watched(/ERROR/u);
  print("fine\nERROR one\nfi");
  print("ne\nERR");
  print("OR two\n");
  vi.advanceTimersByTime(500);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("ERROR one\nERROR two");
  expect(messages[0]).not.toContain("fine");

  print("fine\n");
  vi.advanceTimersByTime(600_000);
  expect(messages).toHaveLength(1);
});

test("a chatty command gives few messages, and they count all lines", () => {
  const { messages, watches, session, print } = watched(/tick/u, 200);
  for (let second = 0; second < 1_800; second += 1) {
    print("tick\n");
    vi.advanceTimersByTime(1_000);
  }
  watches.ended(session);
  expect(messages.length).toBeLessThan(15);
  const counts = messages.map((text) => Number(/(\d+) lines/u.exec(text)?.[1] ?? 1));
  expect(counts.reduce((sum, count) => sum + count)).toBe(1_800);
  expect(messages.at(-2)).toContain("wake-on-text -t 7");
});

test("lines far from each other each come at once, also after a chatty time", () => {
  const { messages, print } = watched(/ERROR/u);
  for (let count = 0; count < 20; count += 1) {
    print("ERROR\n");
    vi.advanceTimersByTime(1_000);
  }
  vi.advanceTimersByTime(600_000);
  const before = messages.length;
  for (let count = 1; count <= 3; count += 1) {
    print("ERROR\n");
    vi.advanceTimersByTime(500);
    expect(messages).toHaveLength(before + count);
    vi.advanceTimersByTime(60_000);
  }
});

test("a prompt without a line end and a redrawn line count", () => {
  const { messages, print } = watched(/90%|\[y\/N\]/u);
  print("10%\r90%\r100%\nProceed? [y/N] ");
  vi.advanceTimersByTime(500);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain("90%\nProceed? [y/N]");
  print("y\ndone\n");
  vi.advanceTimersByTime(600_000);
  expect(messages).toHaveLength(1);
});

test("the end of the command gives the lines that still wait, and a stop gives none", () => {
  const { messages, watches, session, print } = watched(/ERROR/u);
  print("ERROR one\n");
  vi.advanceTimersByTime(500);
  print("ERROR two");
  watches.ended(session);
  expect(messages).toHaveLength(2);
  expect(messages[1]).toContain("ERROR two");

  watches.start(session, "ERROR", /ERROR/u);
  watches.stop(session);
  print("\nERROR three\n");
  vi.advanceTimersByTime(600_000);
  expect(messages).toHaveLength(2);
});

test("a watch goes on after a reload", () => {
  const { messages, watches, session, print } = watched(/ERROR/u);
  print("ERROR one\n");
  watches.dispose();
  new OutputWatches({ sendMessage: ({ content }) => messages.push(content) }).outputCame(session);
  vi.advanceTimersByTime(500);
  expect(messages).toHaveLength(1);
});

test("a new text does not give the lines of an earlier message again", () => {
  const { messages, watches, session, print } = watched(/ERROR/u);
  print("ERROR one\n");
  vi.advanceTimersByTime(500);
  watches.start(session, "ERROR one", /ERROR one/u);
  vi.advanceTimersByTime(600_000);
  expect(messages).toHaveLength(1);
  print("ERROR one\n");
  vi.advanceTimersByTime(500);
  expect(messages).toHaveLength(2);
});
