import { afterEach, expect, test, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { terminalProcessProvider } from "#src/plugins/pi-agent-ide-terminal/src/process-provider.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { TerminalUi } from "#src/plugins/pi-agent-ide-terminal/src/ui.ts";

let manager: TerminalSessionManager | undefined;

afterEach(async () => {
  await manager?.dispose();
  manager = undefined;
});

test.runIf(process.platform !== "win32")(
  "forwards process-overlay input to the live terminal",
  async () => {
    manager = new TerminalSessionManager(() => "abcdef123456");
    const session = manager.start({
      command: "IFS= read -r answer; printf 'received:%s' \"$answer\"",
      background: true,
      cwd: process.cwd(),
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
    });
    const processEntry = terminalProcessProvider(manager).list()[0];
    expect(processEntry?.sendInput).toBeTypeOf("function");

    processEntry?.sendInput?.("from-overlay\r");
    await manager.wait(session.source);

    expect(manager.snapshot(session).output).toContain("received:from-overlay");
  },
);

test.runIf(process.platform !== "win32")(
  "stopping from the process overlay retains the session and wakes the agent",
  async () => {
    manager = new TerminalSessionManager(() => "abcdef123456");
    const sendMessage = vi.fn();
    const appendEntry = vi.fn();
    const api: Partial<ExtensionAPI> = {
      registerMessageRenderer: vi.fn(),
      registerEntryRenderer: vi.fn(),
      sendMessage,
      appendEntry,
    };
    const ui = new TerminalUi(api as ExtensionAPI, manager);
    ui.bind({
      isIdle: () => true,
      sessionManager: { getSessionId: () => "agent" },
    } as ExtensionContext);
    try {
      const session = manager.start({
        command: "echo overlay-fixture; sleep 60",
        background: true,
        cwd: process.cwd(),
        shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
      });
      await vi.waitFor(() => expect(session.output).toContain("overlay-fixture"));
      const provider = terminalProcessProvider(manager);
      const entry = provider.list()[0];
      if (!entry) throw new Error("Missing active terminal");
      await entry.stop();

      expect(provider.list()).toHaveLength(0);
      expect(manager.getById(session.id)).toBe(session);
      expect(manager.snapshot(session)).toMatchObject({
        status: "stopped",
        stoppedByUser: true,
        source: session.source,
      });
      expect(manager.snapshot(session).output).toContain("overlay-fixture");
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
      expect(sendMessage.mock.calls[0]).toMatchObject([
        {
          customType: "terminal-completion",
          details: { sessions: [{ id: session.id, status: "stopped", stoppedByUser: true }] },
        },
        { triggerTurn: true, deliverAs: "steer" },
      ]);
      expect(appendEntry).toHaveBeenCalledTimes(1);
    } finally {
      ui.dispose();
    }
  },
);

test("includes elapsed time and latest output for a running session", () => {
  const snapshot = {
    source: "shell:watch",
    command: "make watch",
    shell: "bash",
    status: "running",
    elapsedMs: 123000,
    output: `${"old line\n".repeat(100)}\u001b[31mlatest-line-827\u001b[0m\n`,
    cwd: "/work/project",
    startedAt: 1700000000000,
    origin: { sessionId: "current" },
  };
  const provider = terminalProcessProvider({ list: () => [snapshot] } as never);
  const item = provider.list()[0];
  if (!item) throw new Error("Missing active terminal");
  expect(item.source).toBe(snapshot.source);
  expect(item.description).toBe(snapshot.command);
  expect(item.cwd).toBe(snapshot.cwd);
  expect(item.startedAt).toBe(snapshot.startedAt);
  expect(item.recoveryDetail).toContain("123");
  expect(item.recoveryDetail).toContain("latest-line-827");
  expect(item.recoveryDetail).not.toContain("\u001b");
  expect(item.recoveryDetail?.length).toBeLessThan(1200);
});
