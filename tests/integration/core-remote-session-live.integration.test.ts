import { execFile, spawn } from "node:child_process";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
  HerdrTerminal,
  type CoreBackend,
} from "#src/plugins/pi-agent-ide-terminal/src/core-terminal.ts";
import { HerdrFramedClient } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";
import { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import { resolveShellProfile } from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";

const exec = promisify(execFile);
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "runs and interacts with a remote Core shell through an isolated machine connection",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-remote-"));
    const cwd = path.join(root, "remote-working-directory");
    await mkdir(cwd);
    const makeEnv = (name: string): NodeJS.ProcessEnv => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HC_SESSION: `pi-remote-${name}`,
        HC_SOCKET: path.join(root, `${name}.sock`),
        XDG_STATE_HOME: path.join(root, `${name}-state`),
        XDG_CONFIG_HOME: path.join(root, `${name}-config`),
      };
      delete env.HC_TERMINAL_ID;
      delete env.HC_SCOPE;
      delete env.HC_TERMINAL_SOCKET;
      return env;
    };
    const local = makeEnv("local");
    const remote = makeEnv("remote");
    const oldParent = process.env.HC_TERMINAL_ID;
    let localStarted = false;
    let remoteStarted = false;
    let observer: HerdrFramedClient | undefined;
    let manager: TerminalSessionManager | undefined;
    const connect = async (): Promise<HerdrFramedClient> => {
      const child = spawn("circus", ["connect"], { env: local, stdio: ["pipe", "pipe", "pipe"] });
      child.stderr.resume();
      const client = new HerdrFramedClient(child.stdout, child.stdin, child);
      await client.open();
      return client;
    };
    try {
      await exec("circus", ["server", "start"], { env: remote });
      remoteStarted = true;
      await exec("circus", ["server", "start"], { env: local });
      localStarted = true;
      // The transport reaches only the second temporary Core, never the user's machines.
      const via = [
        "env",
        ...["HC_SESSION", "HC_SOCKET", "XDG_STATE_HOME", "XDG_CONFIG_HOME"].map((key) => {
          const value = remote[key];
          if (value === undefined) throw new Error(`Missing fixture environment: ${key}`);
          return `${key}=${quote(value)}`;
        }),
        "sh -c",
      ].join(" ");
      await exec("circus", ["machine", "add", "--via", via, "--name", "fixture"], { env: local });
      observer = await connect();
      const parent = (await observer.call("terminal.run", {
        argv: ["/bin/sh", "-c", "sleep 120"],
        no_parent: true,
        no_notify: true,
      })) as { address: string };
      process.env.HC_TERMINAL_ID = parent.address;
      const backend: CoreBackend = {
        connect,
        run: (connection, options) => HerdrTerminal.run(connection, options),
      };
      manager = new TerminalSessionManager(undefined, backend);
      const session = await manager.startCore({
        origin: { toolCallId: "tool", parentToolCallId: "parent", sessionId: "agent" },
        command:
          "printf 'REMOTE_CWD:%s\\n' \"$PWD\"; read -r value; printf 'REMOTE_INPUT:%s\\n' \"$value\"; exit 7",
        background: true,
        cwd,
        displayCwd: `ssh://fixture${cwd}`,
        on: "fixture",
        shell: resolveShellProfile("linux", { SHELL: "/bin/sh" }),
        tool: "bash",
      });
      expect(session?.core, session?.error).toBeDefined();
      if (!session?.core) throw new Error("Core session did not start");
      expect(manager.snapshot(session).cwd).toBe(`ssh://fixture${cwd}`);
      const listing = (await observer.call("terminal.list", { all: true })) as {
        terminals: Array<{ address: string; labels?: Record<string, string> }>;
      };
      const matching = listing.terminals.filter((terminal) => {
        const label = terminal.labels?.["pi.shell"];
        return label && (JSON.parse(label) as { session?: string }).session === session.id;
      });
      expect(matching).toHaveLength(1);
      expect(matching[0]?.address).toMatch(/^fixture\//);
      await manager.write(session.source, "fixture-value\n");
      const completed = await manager.wait(session.source);
      expect(completed.status).toBe("failed");
      expect(completed.exitCode).toBe(7);
      expect(completed.output).toContain(`REMOTE_CWD:${cwd}`);
      expect(completed.output).toContain("REMOTE_INPUT:fixture-value");
    } finally {
      await manager?.dispose();
      observer?.close();
      if (oldParent === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = oldParent;
      if (localStarted) await exec("circus", ["server", "stop"], { env: local });
      if (remoteStarted) await exec("circus", ["server", "stop"], { env: remote });
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000,
);
