import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { HerdrTerminal } from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import { BridgeHarness } from "#src/plugins/pi-agent-ide-terminal/tests/support/bridge-harness.ts";

const exec = promisify(execFile);

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "exposes a real Core session through the v1 bridge and accepts bridge input and stop",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-bridge-"));
    const changes: Record<string, string> = {
      HC_SESSION: "core-bridge-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
    };
    const previous = new Map(
      [...Object.keys(changes), "HC_TERMINAL_ID"].map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, changes);
    let started = false;
    let client: Awaited<ReturnType<typeof HerdrTerminal.connect>>;
    const manager = new TerminalSessionManager();
    let bridge: BridgeHarness | undefined;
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
      bridge = await BridgeHarness.start({ manager, owner: () => "agent" });
      await bridge.ready();
      const session = await manager.startCore({
        origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
        command:
          "printf 'BRIDGE-READY\\n'; read -r value; printf 'BRIDGE-INPUT:%s\\n' \"$value\"; sleep 60",
        background: true,
        cwd: root,
        shell: resolveShellProfile("linux", { SHELL: "/bin/sh" }),
        tool: "bash",
        cols: 80,
        rows: 24,
      });
      if (!session?.core) throw new Error("Core session did not start");
      const h = bridge;
      await h.until(
        () =>
          h.hasItem(session.id, (item) => item.tail.some((line) => line.includes("BRIDGE-READY"))),
        "bridge output",
      );
      expect(h.lastItem(session.id).source).toBe(session.source);
      expect(await h.ask("input", { id: session.id, data: "bridge-value\r" })).toMatchObject({
        ok: true,
      });
      await h.until(
        () =>
          h.hasItem(session.id, (item) =>
            item.tail.some((line) => line.includes("BRIDGE-INPUT:bridge-value")),
          ),
        "bridge input result",
      );
      expect(await h.ask("stop", { id: session.id })).toMatchObject({ ok: true });
      expect((await manager.wait(session.source)).status).not.toBe("running");
    } finally {
      await bridge?.close();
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
