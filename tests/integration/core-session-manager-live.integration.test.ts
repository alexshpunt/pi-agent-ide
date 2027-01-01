import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
  HerdrTerminal,
  type CoreBackend,
  type CoreConnection,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";
import { HerdrFramedClient } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import type { TerminalSession } from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

const exec = promisify(execFile);
const DATA = 0;
const OUTPUT_LOST = 8;
const PAINT_END = 10;

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "retains the loss notice and replacement screen in a real Core session, then resumes live output",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-manager-loss-"));
    const proceed = path.join(root, "proceed");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HC_SESSION: "manager-loss-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
    };
    delete env.HC_TERMINAL_ID;
    delete env.HC_SCOPE;
    const oldParent = process.env.HC_TERMINAL_ID;
    let client: HerdrFramedClient | undefined;
    let manager: TerminalSessionManager | undefined;
    let session: TerminalSession | undefined;
    let release: (() => void) | undefined;
    let started = false;
    try {
      await exec("circus", ["server", "start"], { env });
      started = true;
      const child = spawn("circus", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
      child.stderr.resume();
      client = new HerdrFramedClient(child.stdout, child.stdin, child);
      await client.open();
      const parent = (await client.call("terminal.run", {
        argv: ["/bin/sh", "-c", "sleep 120"],
        no_parent: true,
        no_notify: true,
      })) as { address: string };
      process.env.HC_TERMINAL_ID = parent.address;

      let childAddress = "";
      let firstPaint!: () => void;
      const firstPaintSeen = new Promise<void>((resolve) => {
        firstPaint = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let replacement!: () => void;
      const replacementSeen = new Promise<void>((resolve) => {
        replacement = resolve;
      });
      let blocked = false;
      let lost = false;
      let lossNotice = "";
      const realClient = client;
      const connection: CoreConnection = {
        close: () => realClient.close(),
        call: async (method, params) => {
          const result = await realClient.call(method, params);
          if (method === "terminal.run") childAddress = (result as { address: string }).address;
          return result;
        },
        send: (channel, kind, payload) => realClient.send(channel, kind, payload),
        onDisconnect: (listener) => realClient.onDisconnect(listener),
        onStream: (channel, handler) =>
          realClient.onStream(channel, async (kind, payload) => {
            const before = kind === OUTPUT_LOST ? session?.output : undefined;
            await handler(kind, payload);
            if (kind === OUTPUT_LOST) {
              lost = true;
              if (session && before !== undefined) lossNotice = session.output.slice(before.length);
            } else if (kind === PAINT_END && lost) {
              replacement();
            }
            if (kind === DATA && !blocked) {
              blocked = true;
              firstPaint();
              await gate;
            }
          }),
      };
      const backend: CoreBackend = {
        connect: async () => connection,
        run: (connection, options) => HerdrTerminal.run(connection, options),
      };
      manager = new TerminalSessionManager(undefined, backend);
      session = await manager.startCore({
        origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
        command: `head -c 12582912 /dev/zero | tr '\\000' x; printf '\\nBURST_PROCESSED\\n'; while [ ! -e '${proceed}' ]; do sleep 0.02; done; printf LIVE_AFTER_LOSS; exit 7`,
        background: true,
        cwd: root,
        shell: resolveShellProfile("linux", { SHELL: "/bin/sh" }),
        tool: "bash",
        cols: 80,
        rows: 24,
      });
      expect(session?.core).toBeDefined();
      if (!session?.core) throw new Error("Core session did not start");
      await firstPaintSeen;
      const deadline = Date.now() + 30_000;
      let burstProcessed = false;
      while (!burstProcessed && Date.now() < deadline) {
        const screen = await realClient.call("terminal.read", { terminal: childAddress });
        burstProcessed = JSON.stringify(screen).includes("BURST_PROCESSED");
        if (!burstProcessed) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(burstProcessed).toBe(true);
      release?.();
      await replacementSeen;
      await session.screenReady;
      expect(lost).toBe(true);
      expect(lossNotice.length).toBeGreaterThan(0);
      expect(manager.get(session.source)?.output).toContain(lossNotice);
      const screenDeadline = Date.now() + 10_000;
      while (
        !manager.screenTail(session).join("\n").includes("BURST_PROCESSED") &&
        Date.now() < screenDeadline
      )
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(manager.screenTail(session).join("\n")).toContain("BURST_PROCESSED");
      await writeFile(proceed, "go");
      const completed = await manager.wait(session.source);
      expect(completed.status).toBe("failed");
      expect(completed.exitCode).toBe(7);
      expect(completed.output).toContain("LIVE_AFTER_LOSS");
    } finally {
      release?.();
      await manager?.dispose();
      client?.close();
      if (oldParent === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = oldParent;
      if (started) await exec("circus", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
