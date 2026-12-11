import { afterEach, expect, test } from "vitest";

import { terminalProcessProvider } from "#src/plugins/pi-agent-ide-terminal/src/process-provider.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";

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
