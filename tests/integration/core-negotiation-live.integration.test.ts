import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { TerminalUi } from "#src/plugins/pi-agent-ide-terminal/src/ui.ts";
import {
  HerdrTerminal,
  type CoreConnection,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";

const exec = promisify(execFile);

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "negotiates the real Core features and sends input to an observer with a replaced environment",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-negotiation-"));
    const changes: Record<string, string> = {
      HC_SESSION: "negotiation-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      PI_CORE_INHERITED_TEST: "must-not-leak",
    };
    const previous = new Map(Object.keys(changes).map((key) => [key, process.env[key]]));
    Object.assign(process.env, changes);
    let started = false;
    let client: Awaited<ReturnType<typeof HerdrTerminal.connect>>;
    let viewer: Awaited<ReturnType<typeof HerdrTerminal.connect>>;
    try {
      await exec("circus", ["server", "start"], { env: process.env });
      started = true;
      client = await HerdrTerminal.connect();
      expect(client).toBeDefined();
      if (!client) throw new Error("Core feature negotiation failed");
      const parent = (await client.call("terminal.run", {
        argv: ["/bin/sh", "-c", "sleep 60"],
        no_parent: true,
        no_notify: true,
      })) as { address: string };
      const connected = client;
      let address = "";
      let resized = false;
      let resolvePaint!: () => void;
      const paintFinished = new Promise<void>((resolve) => {
        resolvePaint = resolve;
      });
      const observingClient: CoreConnection = {
        close: () => connected.close(),
        call: async (method, params) => {
          const result = await connected.call(method, params);
          if (method === "terminal.run") address = (result as { address: string }).address;
          return result;
        },
        send: (channel, kind, payload) => connected.send(channel, kind, payload),
        onStream: (channel, handler) =>
          connected.onStream(channel, (kind, payload) => {
            const result = handler(kind, payload);
            if (resized && kind === 10) resolvePaint();
            return result;
          }),
        onDisconnect: (listener) => connected.onDisconnect(listener),
      };
      const terminal = await HerdrTerminal.run(observingClient, {
        parent: parent.address,
        argv: [
          "/bin/sh",
          "-c",
          'read -r value; read -r other; printf \'INPUT:%s OTHER:%s ENV:%s\' "$value" "$other" "${PI_CORE_INHERITED_TEST-unset}"',
        ],
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        cols: 80,
        rows: 24,
        label: {
          version: 1,
          session: "session",
          agent: "agent",
          tool: "bash",
          background: false,
          started: "now",
          command: "read",
          name: null,
        },
      });
      const chunks: Buffer[] = [];
      const paintsAfterResize: Buffer[] = [];
      let resolveResize!: () => void;
      const resizeReceived = new Promise<void>((resolve) => {
        resolveResize = resolve;
      });
      let resolveObserverEcho!: () => void;
      const observerEcho = new Promise<void>((resolve) => {
        resolveObserverEcho = resolve;
      });
      let resolveExternalInput!: () => void;
      const externalInput = new Promise<void>((resolve) => {
        resolveExternalInput = resolve;
      });
      const closed = new Promise<number | null>((resolve, reject) => {
        terminal.listen({
          paint: (data) => {
            if (resized) paintsAfterResize.push(Buffer.from(data));
          },
          data: (data) => {
            chunks.push(Buffer.from(data));
            if (Buffer.concat(chunks).includes(Buffer.from("observer-value")))
              resolveObserverEcho();
          },
          resize: (cols, rows) => {
            if (cols === 100 && rows === 30) {
              resized = true;
              resolveResize();
            }
          },
          outputLost: () => {},
          inputRejected: () => reject(new Error("Input rejected")),
          inputElsewhere: resolveExternalInput,
          end: (code) => resolve(code),
          disconnect: reject,
        });
      });
      viewer = await HerdrTerminal.connect();
      if (!viewer) throw new Error("Second viewer could not connect");
      const attached = (await viewer.call("terminal.attach", {
        terminal: address,
        cols: 80,
        rows: 24,
        caller: parent.address,
      })) as { channel: number };
      viewer.onStream(attached.channel, () => {});
      const size = Buffer.alloc(4);
      size.writeUInt16LE(100, 0);
      size.writeUInt16LE(30, 2);
      viewer.send(attached.channel, 3, size);
      await resizeReceived;
      await paintFinished;
      terminal.write("observer-value\n");
      await observerEcho;
      viewer.send(attached.channel, 0, Buffer.from("viewer-value\n"));
      await externalInput;
      expect(await closed).toBe(0);
      expect(paintsAfterResize.length).toBeGreaterThan(0);
      expect(Buffer.concat(chunks).toString()).toContain(
        "INPUT:observer-value OTHER:viewer-value ENV:unset",
      );
    } finally {
      viewer?.close();
      client?.close();
      if (started) await exec("circus", ["server", "stop"], { env: process.env });
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "reports a second viewer's input and interrupt in the shell snapshot and completion notice",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-interrupt-"));
    const changes: Record<string, string> = {
      HC_SESSION: "interrupt-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      HC_TERMINAL_ID: "",
    };
    const previous = new Map(Object.keys(changes).map((key) => [key, process.env[key]]));
    Object.assign(process.env, changes);
    let started = false;
    let client: Awaited<ReturnType<typeof HerdrTerminal.connect>>;
    let viewer: Awaited<ReturnType<typeof HerdrTerminal.connect>>;
    const manager = new TerminalSessionManager();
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
      sessionManager: { getSessionId: () => "test-session" },
    } as ExtensionContext);
    const until = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 8_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    try {
      await exec("circus", ["server", "start"], { env: process.env });
      started = true;
      client = await HerdrTerminal.connect();
      if (!client) throw new Error("Core feature negotiation failed");
      const parent = (await client.call("terminal.run", {
        argv: ["/bin/sh", "-c", "sleep 60"],
        no_parent: true,
        no_notify: true,
      })) as { address: string };
      process.env.HC_TERMINAL_ID = parent.address;
      let address = "";
      const connected = client;
      const connection: CoreConnection = {
        close: () => connected.close(),
        call: async (method, params) => {
          const result = await connected.call(method, params);
          if (method === "terminal.run") address = (result as { address: string }).address;
          return result;
        },
        send: (channel, kind, payload) => connected.send(channel, kind, payload),
        onStream: (channel, handler) => connected.onStream(channel, handler),
        onDisconnect: (listener) => connected.onDisconnect(listener),
      };
      const session = await manager.startCore({
        origin: { toolCallId: "call", parentToolCallId: "parent-call", sessionId: "test-session" },
        command: "printf READY; exec sleep 60",
        name: "interrupt-test",
        background: true,
        cwd: root,
        shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
        tool: "bash",
        connection,
      });
      if (!session) throw new Error("Core session did not start");
      await until(() => manager.snapshot(session).output.includes("READY"), "shell readiness");
      viewer = await HerdrTerminal.connect();
      if (!viewer) throw new Error("Second viewer could not connect");
      const attached = (await viewer.call("terminal.attach", {
        terminal: address,
        cols: 80,
        rows: 24,
        caller: parent.address,
      })) as { channel: number };
      viewer.onStream(attached.channel, () => {});
      viewer.send(attached.channel, 0, Buffer.from("typed-by-viewer"));
      await until(() => manager.snapshot(session).userInput === true, "external input in snapshot");
      expect(manager.snapshot(session)).toMatchObject({ status: "running", userInput: true });
      viewer.send(attached.channel, 0, Buffer.from([3]));
      await session.completion;
      await until(() => sendMessage.mock.calls.length > 0, "completion notice");
      expect(manager.snapshot(session)).toMatchObject({
        status: "stopped",
        userInput: true,
        stoppedByUser: true,
      });
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage.mock.calls[0]).toMatchObject([
        {
          customType: "terminal-completion",
          details: { sessions: [{ id: session.id, stoppedByUser: true }] },
        },
        { triggerTurn: true, deliverAs: "steer" },
      ]);
      expect(appendEntry.mock.calls[0]).toMatchObject([
        "terminal-completion-display",
        { sessions: [{ id: session.id, status: "stopped" }] },
      ]);
    } finally {
      viewer?.close();
      ui.dispose();
      await manager.dispose();
      client?.close();
      if (started) await exec("circus", ["server", "stop"], { env: process.env });
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
