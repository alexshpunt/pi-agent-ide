import { PassThrough } from "node:stream";
import { expect, test } from "vitest";
import { DapClient } from "#src/plugins/pi-agent-ide-debugger/src/dap-client.ts";
import { DebugSessionManager } from "#src/plugins/pi-agent-ide-debugger/src/session-manager.ts";
import { debuggerPendingWork } from "#src/plugins/pi-agent-ide-debugger/src/pending-work.ts";

test("open debugger sessions hold until deleted or their program terminates", async () => {
  const manager = new DebugSessionManager();
  const session = manager.create({
    adapter: "debugpy",
    program: "fixture.py",
    cwd: "/tmp",
    args: [],
  });
  const configured = debuggerPendingWork(manager);
  expect(configured).toMatchObject([
    { kind: "debugger", state: "configured", wakes: false, startedAt: session.startedAt },
  ]);
  session.status = "stopped";
  expect(debuggerPendingWork(manager)).toMatchObject([{ state: "stopped" }]);
  session.status = "running";
  expect(debuggerPendingWork(manager)).toMatchObject([{ state: "running" }]);
  const stream = new PassThrough();
  const client = DapClient.fromTransport({
    readable: stream,
    writable: new PassThrough(),
    completion: new Promise(() => {}),
    stop: async () => {},
  });
  session.client = client;
  const event = JSON.stringify({ seq: 1, type: "event", event: "terminated" });
  stream.write(`Content-Length: ${Buffer.byteLength(event)}\r\n\r\n${event}`);
  expect(debuggerPendingWork(manager)).toEqual([]);
  expect(client.takeEvent(["terminated"])?.event).toBe("terminated");
  session.client = undefined;
  await manager.delete(session.source);
  expect(debuggerPendingWork(manager)).toEqual([]);
  await client.dispose();
});
