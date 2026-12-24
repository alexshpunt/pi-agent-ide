import { expect, test } from "vitest";

import { wholeStderrLines } from "./ast-grep-stderr.ts";

function read(stderr: readonly string[]): string[] {
  const lines: string[] = [];
  stderr.forEach(wholeStderrLines((line) => lines.push(line)));
  return lines;
}

test("an error written inside a trace line leaves both lines whole", () => {
  const closed = "ERROR: ./closed: Permission denied (os error 13)";
  const other = "ERROR: ./other: Permission denied (os error 13)";
  const traced = "sg: entity|file|open/locked.ts: language=TypeScript";

  expect(read([`sg: entity${closed}`, "|file|open/locked.ts: language=TypeScript"])).toEqual([
    closed,
    traced,
  ]);
  expect(
    read([`sg: entity|file|open/locked.ts: ${closed}`, other, "language=TypeScript", traced]),
  ).toEqual([closed, other, traced, traced]);
});
