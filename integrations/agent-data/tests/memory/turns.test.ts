import { describe, expect, it } from "vitest";
import {
  cleanText,
  lastAssistantReply,
  placeInputs,
  savedPointers,
  withPointers,
  type BranchEntry,
  type TurnMessage,
} from "#agent-data/memory/turns.ts";

const message = (role: string, text: string, extra: Partial<TurnMessage> = {}): TurnMessage => ({
  role,
  content: [{ type: "text", text }],
  ...extra,
});
const entry = (value: TurnMessage): BranchEntry => ({ type: "message", message: value });

describe("memory turns", () => {
  it("drops the timestamp marker and pasted image paths, keeping the user's text", () => {
    expect(
      cleanText(
        "[2026-11-23T10:44:02.020Z]\nвышел катнуть [#image 1]\n\nAttached image paths:\n" +
          "- [#image 1]: /home/user/state/files/t1v6/a.png",
      ),
    ).toBe("вышел катнуть [#image 1]");
    expect(cleanText("   ")).toBe("");
  });

  it("takes the last assistant reply that ended normally", () => {
    const branch = [
      entry(message("assistant", "Good answer")),
      entry(message("user", "Question")),
      entry(message("assistant", "Broken", { stopReason: "error" })),
    ];
    expect(lastAssistantReply(branch)).toBe("Good answer");
    expect(lastAssistantReply([])).toBe("");
  });

  it("places each input at its own user message, newest first, and skips inputs that changed", () => {
    const messages = [
      message("user", "[2026-11-23T10:00:00.000Z]\nда"),
      message("assistant", "Ок"),
      message("user", "да"),
      message("toolResult", "output"),
      message("user", "Expanded skill body"),
    ];
    const first = { text: "да" };
    const second = { text: "да" };
    const transformed = { text: "/skill:x" };
    const places = placeInputs([first, second, transformed], messages);
    expect(places.get(second)).toBe(2);
    expect(places.get(first)).toBe(0);
    expect(places.has(transformed)).toBe(false);
  });

  it("puts saved pointers after their user messages, on every later request, and only from the current branch", () => {
    const kite = [{ address: "memory://toys/kite", kind: "fact", summary: "Blue kite" }];
    const ball = [{ address: "memory://toys/ball", kind: "fact", summary: "Red ball" }];
    const branch: BranchEntry[] = [
      entry(message("user", "Where is the kite?", { timestamp: 100 })),
      { type: "custom", customType: "pointers", data: { timestamp: 100, pointers: kite } },
      { type: "custom", customType: "other", data: { timestamp: 300, pointers: ball } },
      { type: "custom", customType: "pointers", data: { timestamp: 200, pointers: [] } },
      { type: "custom", customType: "pointers", data: { pointers: ball } },
      { type: "custom", customType: "pointers", data: { timestamp: 300, pointers: ball } },
    ];
    const saved = savedPointers(branch, "pointers");
    expect([...saved]).toEqual([
      [100, kite],
      [300, ball],
    ]);

    const messages = [
      message("user", "Where is the kite?", { timestamp: 100 }),
      message("assistant", "In the cupboard.", { timestamp: 150 }),
      message("user", "And now?", { timestamp: 200 }),
      message("toolResult", "output", { timestamp: 300 }),
      message("user", "And the ball?", { timestamp: 300 }),
    ];
    const block = (_pointers: unknown, user: TurnMessage) => ({
      role: "custom",
      for: user.timestamp,
    });
    const result = withPointers(messages, saved, block);
    expect(result.map((item) => ("for" in item ? `pointers ${item.for}` : item.role))).toEqual([
      "user",
      "pointers 100",
      "assistant",
      "user",
      "toolResult",
      "user",
      "pointers 300",
    ]);
    expect(withPointers(messages, savedPointers([], "pointers"), block)).toEqual(messages);
    const empty = new Map<number, never[]>();
    expect(withPointers(messages, empty, block)).toBe(messages);
  });
});
