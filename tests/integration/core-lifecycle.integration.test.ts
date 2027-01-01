import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, expect, it } from "vitest";
import { HerdrFramedClient } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { forceStandaloneIntegrationFile } from "#integration/support/pi-runtime/standalone.ts";

const exec = promisify(execFile);
const restore = forceStandaloneIntegrationFile();
afterAll(restore);

type TerminalRecord = {
  address: string;
  state: string;
  parent?: string;
  labels?: Record<string, string>;
};
type TerminalList = { terminals: TerminalRecord[] };

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "keeps a Core-backed shell usable across Pi reload and stops it when Pi exits",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-lifecycle-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HC_SESSION: "pi-lifecycle-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
    };
    delete env.HC_TERMINAL_ID;
    delete env.HC_SCOPE;
    delete env.HC_TERMINAL_SOCKET;
    let started = false;
    let client: HerdrFramedClient | undefined;
    try {
      await exec("circus", ["server", "start"], { env });
      started = true;
      const process = spawn("circus", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
      process.stderr.resume();
      client = new HerdrFramedClient(process.stdout, process.stdin, process);
      await client.open();
      const parent = (await client.call("terminal.run", {
        argv: ["/bin/sh", "-c", "sleep 120"],
        no_parent: true,
        no_notify: true,
      })) as { address: string };
      await mkdir(path.join(root, ".pi/pi-agent-ide"), { recursive: true });
      await writeFile(
        path.join(root, ".pi/pi-agent-ide/extensions.json"),
        JSON.stringify({
          noAnimations: true,
          noPostProcessing: true,
          disabled: [
            "ide.ast",
            "ide.lsp",
            "ide.formatter",
            "ide.lint",
            "ide.changes",
            "ide.diagnostics",
            "ide.debugger",
          ],
        }),
      );
      const call = (id: string, name: string, args: Record<string, unknown>) =>
        assistantMessage([toolCall({ id, name, arguments: args })]);
      const run = await new PiIntegrationTest({
        testName: "core-lifecycle",
        artifactsDir: testArtifactsDir(import.meta.filename, path.resolve(".tmp/test-runs")),
        cwd: root,
        rawMode: false,
        isolateUserResources: true,
        environment: {
          HC_SESSION: env.HC_SESSION,
          HC_SOCKET: env.HC_SOCKET,
          XDG_STATE_HOME: env.XDG_STATE_HOME,
          XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
          HC_TERMINAL_ID: parent.address,
          HC_SCOPE: "",
          HC_TERMINAL_SOCKET: "",
          SHELL: "/bin/bash",
        },
        extensions: [
          path.resolve("src/pi-agent-ide.ts"),
          path.resolve("tests/integration/core-lifecycle-fixture.ts"),
        ],
        tools: ["bash", "read", "write"],
        timeoutMs: 60_000,
        conversation: [
          call("live", "bash", {
            command:
              "printf 'CORE-BEFORE-RELOAD\\n'; touch core-started; read -r value; printf 'CORE-INPUT:%s\\n' \"$value\"; touch core-input-seen; while :; do sleep 1; done",
            background: true,
          }),
          call("wait-start", "bash", {
            command:
              "for i in $(seq 1 200); do [ -f core-started ] && exit 0; sleep 0.02; done; exit 1",
          }),
          assistantMessage([text("The shell is ready for reload.")]),
          call("read-after", "read", { path: "lifecycle:live" }),
          call("send", "write", { path: "lifecycle:live", content: "retained-input\n" }),
          call("wait-input", "bash", {
            command:
              "for i in $(seq 1 200); do [ -f core-input-seen ] && exit 0; sleep 0.02; done; exit 1",
          }),
          call("read-input", "read", { path: "lifecycle:live" }),
          assistantMessage([text("The retained shell accepted input.")]),
        ],
      }).run("/core-lifecycle");
      for (const id of ["live", "wait-start", "read-after", "send", "wait-input", "read-input"])
        expect(getToolExecution(run, id).isError, id).toBe(false);
      expect(getToolResultText(run, "read-after")).toContain("CORE-BEFORE-RELOAD");
      expect(getToolResultText(run, "read-input")).toContain("CORE-INPUT:retained-input");
      expect(await readFile(path.join(root, "core-lifecycle-reloaded"), "utf8")).toBe("reload");
      const reference = await readFile(path.join(root, "core-lifecycle-reference"), "utf8");
      const before = JSON.parse(
        await readFile(path.join(root, "core-lifecycle-before.json"), "utf8"),
      ) as TerminalList;
      const owned = before.terminals.filter((terminal) => {
        const label = terminal.labels?.["pi.shell"];
        if (!label) return false;
        return (
          (JSON.parse(label) as { session?: string }).session === reference.slice("shell:".length)
        );
      });
      expect(owned).toHaveLength(1);
      expect(owned[0]?.state).toBe("live");
      expect(owned[0]?.parent).toBe(parent.address);
      const address = owned[0]?.address;
      expect(address).toBeTruthy();
      const deadline = Date.now() + 10_000;
      let stillLive = true;
      while (stillLive && Date.now() < deadline) {
        const after = (await client.call("terminal.list", { all: true })) as TerminalList;
        stillLive = after.terminals.some(
          (terminal) => terminal.address === address && terminal.state === "live",
        );
        if (stillLive) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(stillLive).toBe(false);
    } finally {
      client?.close();
      if (started) await exec("circus", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  80_000,
);
