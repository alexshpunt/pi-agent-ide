import { expect, test } from "vitest";

import { debuggerProcessProvider } from "#src/plugins/pi-agent-ide-debugger/src/process-provider.ts";
import { DebugSessionManager } from "#src/plugins/pi-agent-ide-debugger/src/session-manager.ts";

test("publishes the working directory and start time of a debug session", () => {
  const manager = new DebugSessionManager();
  const before = Date.now();
  const session = manager.create({
    adapter: "debugpy",
    program: "/workspace/example.py",
    cwd: "/workspace",
    args: [],
  });

  const [item] = debuggerProcessProvider(manager).list();

  expect(item?.source).toBe(session.source);
  expect(item?.cwd).toBe("/workspace");
  expect(item?.startedAt).toBeGreaterThanOrEqual(before);
  expect(item?.startedAt).toBeLessThanOrEqual(Date.now());
});
