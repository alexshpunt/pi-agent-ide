import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { remoteLocation } from "#src/backend/identity.ts";
import type { SshProcessChannel } from "#src/backend/ssh-channel.ts";
import { SshBackend } from "#src/backend/ssh.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { terminalPendingWork } from "#src/plugins/pi-agent-ide-terminal/src/pending.ts";

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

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
  it("blocks handoff until a finished background shell delivers its completion", () => {
    const session = {
      id: "finished",
      origin: { sessionId: "owner" },
      background: true,
      status: "completed",
      command: "private-fixture-command",
      cwd: "/fixture",
      source: "shell:finished",
      startedAt: 1_000,
      endedAt: 2_000,
      completionDelivered: false,
    };
    const manager = {
      list: () => [session],
      getById: () => session,
      pendingRemoteStarts: () => [],
    } as never;

    expect(terminalPendingWork(manager, "owner", 3_000)).toMatchObject([
      { endedAt: 2_000, wakes: true },
    ]);
    expect(terminalPendingWork(manager, "owner", 600_000)).toEqual([]);
    const blockers = terminalPendingWork(manager, "owner", 600_000, "pane-handoff");
    expect(blockers).toMatchObject([{ kind: "shell", state: "delivering", wakes: true }]);
    expect(blockers[0]).not.toHaveProperty("endedAt");
    expect(blockers[0]?.summary).not.toContain(session.command);

    session.completionDelivered = true;
    expect(terminalPendingWork(manager, "owner", 3_000, "pane-handoff")).toEqual([]);
    expect(terminalPendingWork(manager, "owner", 3_000)).toMatchObject([
      { endedAt: 2_000, wakes: false },
    ]);
  });

  it("blocks handoff on an in-flight remote start before the channel registers", async () => {
    const ready = deferred<SshProcessChannel>();
    const exit = deferred<{ exitCode: number }>();
    class DelayedSsh extends SshBackend {
      override startProcess(): Promise<SshProcessChannel> {
        return ready.promise;
      }
    }
    const backend = new DelayedSsh({ id: "fixture", host: "fixture", workspace: "/fixture" });
    const location = remoteLocation("fixture", "/fixture");
    const manager = new TerminalSessionManager();
    const started = manager.startRemote({
      command: "private-fixture-command",
      background: true,
      origin: { sessionId: "owner", toolCallId: "call", parentToolCallId: "call" },
      remote: { backend, location },
    });
    const channel: SshProcessChannel = {
      source: location.source,
      pid: 314,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      completion: exit.promise,
      write: async () => {},
      end: async () => {},
      resize: async () => {},
      stop: () => exit.promise,
    };
    const handoff = (owner = "owner", now = Date.now()) =>
      terminalPendingWork(manager, owner, now, "pane-handoff");

    try {
      expect(manager.list()).toEqual([]);
      expect(terminalPendingWork(manager, "owner")).toEqual([]);
      expect(handoff("other")).toEqual([]);
      expect(handoff()).toMatchObject([{ kind: "shell", state: "starting" }]);
      expect(handoff()[0]).not.toHaveProperty("endedAt");
      expect(handoff()[0]?.summary).not.toContain("private-fixture-command");

      ready.resolve(channel);
      await started;
      expect(handoff()).toMatchObject([{ kind: "shell", state: "running" }]);
    } finally {
      ready.resolve(channel);
      exit.resolve({ exitCode: 0 });
      const session = await started;
      await manager.delete(session.source);
      await manager.dispose();
    }
  });
});
