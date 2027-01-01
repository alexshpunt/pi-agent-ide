import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HerdrTerminal,
  type CoreConnection,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";

const exec = promisify(execFile);
const KEYS = [
  "HC_SESSION",
  "HC_SOCKET",
  "XDG_STATE_HOME",
  "XDG_CONFIG_HOME",
  "HC_TERMINAL_ID",
  "HC_SCOPE",
  "HC_TERMINAL_SOCKET",
];

describe.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")("a restart of a real Core", () => {
  const previous = new Map(KEYS.map((key) => [key, process.env[key]]));
  let root: string;
  let reachable: boolean;
  let client: CoreConnection | undefined;
  let manager: TerminalSessionManager;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "pi-core-restart-"));
    for (const key of KEYS) delete process.env[key];
    process.env.HC_SESSION = "core-restart-test";
    process.env.HC_SOCKET = path.join(root, "core.sock");
    process.env.XDG_STATE_HOME = path.join(root, "state");
    process.env.XDG_CONFIG_HOME = path.join(root, "config");
    await exec("circus", ["server", "start"]);
    client = await HerdrTerminal.connect();
    if (!client) throw new Error("Core feature negotiation failed");
    const parent = (await client.call("terminal.run", {
      argv: ["/bin/sh", "-c", "sleep 120"],
      no_parent: true,
      no_notify: true,
    })) as { address: string };
    process.env.HC_TERMINAL_ID = parent.address;
    reachable = true;
    manager = new TerminalSessionManager(undefined, {
      connect: async () => (reachable ? await HerdrTerminal.connect() : undefined),
      run: (connection, options) => HerdrTerminal.run(connection, options),
    });
  });

  afterEach(async () => {
    await manager.dispose();
    client?.close();
    await exec("circus", ["server", "stop"]);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  const start = async (command: string) => {
    const session = await manager.startCore({
      origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
      command,
      background: true,
      cwd: root,
      shell: resolveShellProfile("linux", { SHELL: "/bin/bash" }),
      tool: "bash",
      cols: 80,
      rows: 24,
    });
    if (!session) throw new Error("Core session did not start");
    return session;
  };
  const printed = (output: string) => output.replaceAll("\r", "").trimEnd().split("\n");

  it("loses no output of a running command and repeats none", async () => {
    const count = 400;
    const session = await start(
      `for i in $(seq 1 ${count}); do echo tick $i; sleep 0.01; done; exit 5`,
    );
    for (const awayMs of [0, 700]) {
      await expect.poll(() => session.core?.reconnecting).toBeUndefined();
      reachable = awayMs === 0;
      await exec("circus", ["server", "restart"]);
      await new Promise((resolve) => setTimeout(resolve, awayMs));
      expect(session.status).toBe("running");
      reachable = true;
    }
    await session.completion;
    expect(session).toMatchObject({ status: "failed", exitCode: 5 });
    expect(printed(session.output)).toEqual(
      Array.from({ length: count }, (_, index) => `tick ${index + 1}`),
    );
  }, 60_000);

  it("gives the result of a command that ended meanwhile", async () => {
    const session = await start(
      'printf "a%.0s" $(seq 1 200); echo; until [ -e go ]; do sleep 0.02; done; echo end; exit 3',
    );
    await expect.poll(() => session.output).toContain("a".repeat(200));
    reachable = false;
    await exec("circus", ["server", "restart"]);
    await writeFile(path.join(root, "go"), "");
    await new Promise((resolve) => setTimeout(resolve, 500));
    reachable = true;
    await session.completion;
    expect(session).toMatchObject({ status: "failed", exitCode: 3 });
    expect(printed(session.output)).toEqual(["a".repeat(200), "end"]);
  }, 60_000);
});
