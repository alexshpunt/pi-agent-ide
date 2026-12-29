import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";

import { formatAgentTerminalSnapshot } from "#src/plugins/pi-agent-ide-terminal/src/output-limits.ts";
import { terminalPendingWork } from "#src/plugins/pi-agent-ide-terminal/src/pending.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { registerTerminalTools } from "#src/plugins/pi-agent-ide-terminal/src/tools.ts";
import type {
  CoreBackend,
  CoreConnection,
  HerdrCallbacks,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";

test.each([false, true])(
  "Core terminal address survives updates and result (background=%s)",
  async (background) => {
    const previous = process.env.HC_TERMINAL_ID;
    process.env.HC_TERMINAL_ID = "parent";
    let callbacks: HerdrCallbacks | undefined;
    const connection: CoreConnection = {
      close() {},
      async call() {
        return {};
      },
      send() {},
      onStream() {
        return () => {};
      },
      onDisconnect() {
        return () => {};
      },
    };
    const backend: CoreBackend = {
      async connect() {
        return connection;
      },
      async run() {
        return {
          address: "machine/t123",
          close() {},
          listen(value) {
            callbacks = value;
          },
          write() {},
          async stop() {
            callbacks?.end(0, null, "exited");
          },
          async updateLabel() {},
        };
      },
    };
    const manager = new TerminalSessionManager(() => "123456abcdef", backend);
    let tool: ToolDefinition | undefined;
    registerTerminalTools(
      {
        registerTool(definition) {
          if (definition.name === "bash") tool = definition as ToolDefinition;
        },
      },
      manager,
      resolveShellProfile("linux", { SHELL: "/bin/bash" }),
      { bind: vi.fn(), notifyWaitTransition: vi.fn() },
      undefined,
      undefined,
      () => ({ toolCallId: "call", parentToolCallId: "call", sessionId: "agent" }),
    );
    const updates: unknown[] = [];
    try {
      if (!tool) throw new Error("Tool not registered");
      const running = tool.execute(
        "call",
        { command: "example", background },
        undefined,
        (update) => {
          updates.push(update.details);
        },
        { cwd: "/tmp" } as ExtensionToolContext,
      );
      await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0));
      callbacks?.end(0, null, "exited");
      const result = await running;
      expect(
        updates.every(
          (details) => (details as { herdrTerminal?: string }).herdrTerminal === "machine/t123",
        ),
      ).toBe(true);
      expect(result.details).toMatchObject({ herdrTerminal: "machine/t123" });
    } finally {
      await manager.dispose();
      if (previous === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = previous;
    }
  },
);
test.runIf(process.platform !== "win32").each(["timeout", "abort"] as const)(
  "keeps launch ownership when the foreground wait ends by %s",
  async (reason) => {
    const manager = new TerminalSessionManager();
    let tool: ToolDefinition | undefined;
    const notifyWaitTransition = vi.fn();
    vi.spyOn(manager, "startCore").mockResolvedValue(undefined);
    const origin = { toolCallId: "launch", parentToolCallId: "outer", sessionId: "session-a" };
    registerTerminalTools(
      {
        registerTool: (definition) => {
          if (definition.name === "bash") tool = definition as ToolDefinition;
        },
      },
      manager,
      resolveShellProfile("linux", { SHELL: "/bin/bash" }),
      { bind: vi.fn(), notifyWaitTransition },
      undefined,
      undefined,
      () => origin,
    );
    const abort = new AbortController();
    const timer = reason === "abort" ? setTimeout(() => abort.abort(), 30) : undefined;
    try {
      if (!tool) throw new Error("Terminal tool was not registered");
      const result = await tool.execute(
        "launch",
        {
          command: "IFS= read -r answer; printf 'finished:%s' \"$answer\"",
          timeoutSeconds: reason === "timeout" ? 0.1 : 30,
        },
        abort.signal,
        undefined,
        { cwd: process.cwd() } as ExtensionToolContext,
      );
      const snapshot = result.details as {
        source: string;
        origin: typeof origin;
        status: string;
        background: boolean;
        waitReason?: string;
      };
      expect(snapshot).toMatchObject({
        origin,
        status: "running",
        background: true,
        ...(reason === "timeout" ? { waitReason: "timeout" } : {}),
      });
      expect(snapshot).not.toHaveProperty("herdrTerminal");
      expect(notifyWaitTransition).toHaveBeenCalledTimes(reason === "abort" ? 1 : 0);
      await manager.write(snapshot.source, "ok\n");
      const completed = await manager.wait(snapshot.source);
      expect(manager.snapshot(completed).origin).toEqual(origin);
      expect(completed.output).toContain("finished:ok");
    } finally {
      clearTimeout(timer);
      await manager.dispose();
    }
  },
);
test.runIf(process.platform !== "win32")(
  "releases a wait using only the manager API available before reload",
  async () => {
    const manager = new TerminalSessionManager();
    const context = { cwd: process.cwd() } as ExtensionToolContext;
    let execute: (() => Promise<unknown>) | undefined;
    const registerTool: ExtensionAPI["registerTool"] = (definition) => {
      if (definition.name !== "bash") return;
      const tool = definition as ToolDefinition;
      execute = async () =>
        tool.execute(
          "retained-manager",
          {
            command: "IFS= read -r answer; printf 'received:%s' \"$answer\"",
            timeoutSeconds: 30,
          },
          undefined,
          undefined,
          context,
        );
    };
    const notifyWaitTransition = vi.fn();
    const release = registerTerminalTools(
      { registerTool },
      manager,
      resolveShellProfile("linux", { SHELL: "/bin/bash" }),
      {
        bind: vi.fn(),
        notifyWaitTransition,
      },
      undefined,
      undefined,
      () => ({
        toolCallId: "retained-manager",
        parentToolCallId: "root-launch",
        sessionId: "session-a",
      }),
    );
    try {
      if (execute === undefined) throw new Error("Terminal tool was not registered");
      // An old retained manager has no steering-specific method or new private fields.
      const start = manager.start.bind(manager);
      vi.spyOn(manager, "start").mockImplementation(({ origin: _origin, ...options }) =>
        start(options),
      );
      Object.defineProperty(manager, "pendingRemoteStarts", { value: undefined });
      expect(manager).not.toHaveProperty("releaseForegroundWaits");
      const foregroundWait = vi.spyOn(manager, "waitForForeground");
      const waiting = execute();
      await vi.waitFor(() => expect(foregroundWait).toHaveBeenCalled());
      const source = manager.list()[0]?.source;
      if (source === undefined) throw new Error("Terminal session was not started");
      const pid = manager.get(source)?.process?.pid;
      release();
      const result = (await waiting) as {
        details: {
          source: string;
          pid: number;
          background: boolean;
          status: string;
          waitReason: string;
        };
      };
      expect(result.details).toMatchObject({
        source,
        pid,
        background: true,
        status: "running",
        waitReason: "steering",
      });
      expect(notifyWaitTransition).not.toHaveBeenCalled();
      expect(terminalPendingWork(manager, "session-a")).toMatchObject([
        { kind: "shell", state: "running" },
      ]);
      expect(terminalPendingWork(manager, "session-a", Date.now(), "pane-handoff")).toMatchObject([
        { kind: "shell", state: "running" },
      ]);
      await manager.write(source, "hello");
      await manager.write(source, "\r");
      const completed = await manager.wait(source);
      expect(completed.output).toContain("received:hello");
      expect(manager.snapshot(completed).origin).toEqual({
        toolCallId: "retained-manager",
        parentToolCallId: "root-launch",
        sessionId: "session-a",
      });
      expect(formatAgentTerminalSnapshot(manager.snapshot(completed))).not.toContain("next:");
      release();
    } finally {
      await manager.dispose();
    }
  },
);
