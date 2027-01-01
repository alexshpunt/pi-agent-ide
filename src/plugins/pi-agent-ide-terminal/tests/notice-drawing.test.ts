import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";

import { registerNoticeDrawing } from "#src/plugins/pi-agent-ide-terminal/src/notice-drawing.ts";

const theme = { fg: (_color: string, text: string) => text, bg: (_: string, text: string) => text };
const snapshot = {
  id: "one",
  source: "1",
  command: "npm test",
  cwd: "/workspace",
  shell: "Bash",
  shellFamily: "posix",
  background: true,
  status: "completed",
  startedAt: 0,
  elapsedMs: 1_000,
  output: "all passed",
};

test("the notices of a background command show it, also in the messages of older sessions", () => {
  const shown = new Map<string, string>();
  const draw = (type: string, render: (...input: never[]) => unknown, field: string) => {
    const data = type.includes("completion") ? { sessions: [snapshot] } : snapshot;
    const view = render(...([{ [field]: data }, { expanded: true }, theme] as never[]));
    shown.set(type, (view as { render(width: number): string[] }).render(100).join("\n"));
  };
  registerNoticeDrawing({
    registerMessageRenderer: (type, render) => {
      draw(type, render, "details");
    },
    registerEntryRenderer: (type, render) => {
      draw(type, render, "data");
    },
  } satisfies Pick<ExtensionAPI, "registerMessageRenderer" | "registerEntryRenderer">);

  expect([...shown.keys()].toSorted()).toEqual([
    "terminal-completion",
    "terminal-completion-display",
    "terminal-stale",
    "terminal-stale-display",
  ]);
  for (const text of shown.values()) expect(text).toContain("all passed");
});
