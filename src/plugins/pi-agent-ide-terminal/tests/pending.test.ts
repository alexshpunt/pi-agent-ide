import { describe, expect, it } from "vitest";
import { terminalPendingWork } from "#src/plugins/pi-agent-ide-terminal/src/pending.ts";

describe("terminal pending snapshot", () => {
  it("shows current background work and recent completion for the owning session", () => {
    const sessions = [
      {
        id: "a",
        origin: { sessionId: "owner" },
        background: true,
        status: "running",
        command: "cargo fixture\nprivate second line",
        cwd: "/fixture",
        source: "shell:a",
        startedAt: 1000,
        completionDelivered: false,
      },
      {
        id: "b",
        origin: { sessionId: "owner" },
        background: true,
        status: "completed",
        command: "done",
        cwd: "/fixture",
        source: "shell:b",
        startedAt: 1000,
        endedAt: 2000,
        exitCode: 3,
        completionDelivered: true,
      },
      {
        id: "c",
        origin: { sessionId: "other" },
        background: true,
        status: "running",
        command: "other",
        cwd: "/fixture",
        source: "shell:c",
        startedAt: 1000,
      },
    ];
    const manager = {
      list: () => sessions,
      getById: (id: string) => sessions.find((s) => s.id === id),
    } as never;
    const items = terminalPendingWork(manager, "owner", 3000);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ wakes: true, startedAt: 1000 });
    expect(items[0]?.summary).toContain("cargo fixture");
    expect(items[0]?.summary).not.toContain("private second line");
    expect(items[1]).toMatchObject({ wakes: false, startedAt: 1000, endedAt: 2000 });
    expect(items[1]?.state).toContain("3");
    expect(terminalPendingWork(manager, "owner", 400_000)).toHaveLength(1);
    expect(terminalPendingWork(manager)).toEqual([]);
  });
});
