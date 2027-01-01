import { expect, test } from "vitest";
import { diagnosticEntryGroups, sendDiagnostics } from "./diagnostic-notice.ts";

test("one buffered delivery keeps separate tool owners and leaves unowned findings unclaimed", () => {
  const notification = (filePath: string, parentToolCallId?: string) => ({
    filePath,
    parentToolCallId,
    text: filePath,
    results: [
      {
        source: "checker",
        status: "ready" as const,
        diagnostics: [
          { line: 1, column: 1, severity: "error" as const, code: "fixture", message: "detail" },
        ],
      },
    ],
  });
  const groups = diagnosticEntryGroups([
    notification("a.ts", "first"),
    notification("b.ts", "second"),
    notification("c.ts", "first"),
    notification("unowned.ts"),
  ]);
  expect(
    groups.map((group) => ({
      owner: group.parentToolCallId,
      files: group.files.map((file) => file.filePath),
    })),
  ).toEqual([
    { owner: "first", files: ["a.ts", "c.ts"] },
    { owner: "second", files: ["b.ts"] },
    { owner: undefined, files: ["unowned.ts"] },
  ]);
  expect(groups[2]).not.toHaveProperty("parentToolCallId");
});

test("new errors wake the agent, and other findings go only to the chat", () => {
  const file = (filePath: string, text: string) => ({
    filePath,
    text,
    results: [
      {
        source: "checker",
        status: "ready" as const,
        diagnostics: [
          { line: 1, column: 1, severity: "warning" as const, code: "fixture", message: "x" },
        ],
      },
    ],
  });
  const sent = (...files: Parameters<typeof sendDiagnostics>[1]) => {
    const messages: unknown[] = [];
    let entries = 0;
    sendDiagnostics(
      {
        sendMessage: (message, options) => messages.push([message.content, options]),
        appendEntry: () => entries++,
      },
      files,
    );
    return { messages, entries };
  };
  expect(sent(file("untidy.ts", ""))).toEqual({ messages: [], entries: 1 });
  const { messages, entries } = sent(file("untidy.ts", ""), file("bad.ts", "bad.ts:1 broken"));
  expect(entries).toBe(1);
  expect(messages).toEqual([
    [expect.stringMatching(/\nbad\.ts:1 broken$/u), { triggerTurn: true, deliverAs: "steer" }],
  ]);
});

test("errors of files that the agent did not change have their own part, and it is short", () => {
  const messages: string[] = [];
  const file = (filePath: string, lines: number, isAffected?: true) => ({
    filePath,
    results: [],
    text: Array.from({ length: lines }, (_, index) => `${filePath}:${index + 1}`).join("\n"),
    ...(isAffected && { isAffected }),
  });
  sendDiagnostics(
    {
      sendMessage: ({ content }) => void messages.push(content),
      appendEntry: () => {},
    },
    [file("user.ts", 30, true), file("edited.ts", 1)],
  );
  const lines = messages.join("\n").split("\n");
  expect(lines[1]).toBe("edited.ts:1");
  expect(lines.slice(3, -1)).toEqual(
    Array.from({ length: 10 }, (_, index) => `user.ts:${index + 1}`),
  );
});
