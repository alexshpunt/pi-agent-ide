import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { BRIDGE_VERSION } from "#src/plugins/pi-agent-ide-terminal/src/bridge/protocol.ts";
import { TerminalBridge } from "#src/plugins/pi-agent-ide-terminal/src/bridge/terminal-bridge.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { TerminalUi } from "#src/plugins/pi-agent-ide-terminal/src/ui.ts";

/**
 * What the agent and the saved history see when a background terminal ends: on its own (the
 * agent is notified) or because the user pressed Stop in a GUI (the agent is notified and the
 * session keeps its output and exit status).
 */

interface Wire {
  readonly type?: string;
  readonly requestId?: string;
  readonly ok?: boolean;
  readonly item?: { readonly id: string; readonly status: string };
  readonly result?: { readonly text?: string; readonly ended?: boolean };
}

let directory: string;
let server: Server;
let broker: Socket | undefined;
let records: Wire[];
let manager: TerminalSessionManager;
let bridge: TerminalBridge;
let ui: TerminalUi;
let requests = 0;
const sendMessage = vi.fn();
const appendEntry = vi.fn();

const shell = () => resolveShellProfile("linux", { SHELL: "/bin/bash" });

async function until(predicate: () => boolean, label: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function ask(op: string, fields: Record<string, unknown>): Promise<Wire> {
  requests += 1;
  const requestId = `r${requests}`;
  broker?.write(`${JSON.stringify({ v: BRIDGE_VERSION, requestId, op, ...fields })}\n`);
  await until(() => records.some((r) => r.requestId === requestId), `the response to ${op}`);
  return records.find((r) => r.requestId === requestId) as Wire;
}

const reported = (id: string, status: string) =>
  records.some((r) => r.type === "changed" && r.item?.id === id && r.item.status === status);

function launch(name: string, command: string) {
  const session = manager.start({
    command,
    name,
    background: true,
    cwd: process.cwd(),
    shell: shell(),
  });
  session.origin = { toolCallId: `${name}-call`, parentToolCallId: "root-call", sessionId: "s-1" };
  return session;
}

beforeEach(async () => {
  requests = 0;
  records = [];
  broker = undefined;
  sendMessage.mockReset();
  appendEntry.mockReset();
  directory = await mkdtemp(join(tmpdir(), "bridge-stop-"));
  const socketPath = join(directory, "t");
  server = createServer((socket) => {
    broker = socket;
    let pending = "";
    socket.setEncoding("utf8");
    socket.on("data", (text: string) => {
      pending += text;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        records.push(JSON.parse(pending.slice(0, end)) as Wire);
        pending = pending.slice(end + 1);
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  manager = new TerminalSessionManager();
  const api: Partial<ExtensionAPI> = {
    registerMessageRenderer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    sendMessage,
    appendEntry,
  };
  ui = new TerminalUi(api as ExtensionAPI, manager);
  ui.bind({
    isIdle: () => true,
    sessionManager: { getSessionId: () => "s-1" },
  } as ExtensionContext);
  bridge = new TerminalBridge(
    manager,
    { socketPath, token: "tok", bridgeId: "bridge-1" },
    () => "s-1",
    (session) => ui.stopByUser(session),
  );
});

afterEach(async () => {
  bridge.dispose();
  ui.dispose();
  broker?.destroy();
  await manager.dispose();
  server.close();
  await rm(directory, { recursive: true, force: true });
});

describe.runIf(process.platform !== "win32")(
  "how a background terminal's end reaches the agent",
  () => {
    test("a Stop from the GUI wakes the agent and keeps the log", async () => {
      await until(() => records.some((r) => r.type === "snapshot"), "the snapshot");
      const session = launch("watcher", "echo started; sleep 60");
      await until(() => reported(session.id, "running"), "the running item");

      expect((await ask("stop", { id: session.id })).ok).toBe(true);
      await until(() => reported(session.id, "stopped"), "the stopped item");
      await until(() => sendMessage.mock.calls.length > 0, "the completion message");

      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage.mock.calls[0]).toMatchObject([
        {
          customType: "terminal-completion",
          details: { sessions: [{ id: session.id, stoppedByUser: true }] },
        },
        { triggerTurn: true, deliverAs: "steer" },
      ]);
      expect(appendEntry).toHaveBeenCalledTimes(1);
      expect(appendEntry.mock.calls[0]).toMatchObject([
        "terminal-completion-display",
        {
          parentToolCallId: "root-call",
          sessions: [{ id: session.id, status: "stopped", source: "shell:watcher" }],
        },
      ]);
      const read = await ask("read", { id: session.id });
      expect(read.result?.text).toContain("started");
      expect(read.result?.ended).toBe(true);
      expect(manager.getById(session.id)?.status).toBe("stopped");
    });

    test("a terminal that ends on its own still wakes the agent with one completion message", async () => {
      await until(() => records.some((r) => r.type === "snapshot"), "the snapshot");
      const session = launch("finisher", "echo done; exit 3");
      await until(() => reported(session.id, "failed"), "the failed item");
      await until(() => sendMessage.mock.calls.length > 0, "the completion message");

      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage.mock.calls[0]).toMatchObject([
        { customType: "terminal-completion", display: false },
        { triggerTurn: true, deliverAs: "steer" },
      ]);
      expect(appendEntry.mock.calls[0]).toMatchObject([
        "terminal-completion-display",
        {
          parentToolCallId: "root-call",
          sessions: [{ id: session.id, status: "failed", exitCode: 3 }],
        },
      ]);
    });

    test("stopping a terminal that already ended changes nothing", async () => {
      await until(() => records.some((r) => r.type === "snapshot"), "the snapshot");
      const session = launch("quick", "echo hi");
      await until(() => sendMessage.mock.calls.length > 0, "the completion message");
      expect((await ask("stop", { id: session.id })).ok).toBe(true);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(appendEntry).toHaveBeenCalledTimes(1);
    });
  },
);
