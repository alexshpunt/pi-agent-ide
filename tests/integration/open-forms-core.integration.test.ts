import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, expect, it } from "vitest";
import { HerdrFramedClient } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";
import {
  assistantMessage,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
  getToolExecution,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { forceStandaloneIntegrationFile } from "#integration/support/pi-runtime/standalone.ts";

const exec = promisify(execFile);
const restore = forceStandaloneIntegrationFile();
afterAll(restore);

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "publishes full open-form snapshots on a real Core terminal",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-open-forms-core-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HC_SESSION: "open-forms-test",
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
      const terminal = (await client.call("terminal.run", {
        argv: ["/bin/sh", "-c", "sleep 120"],
        no_parent: true,
        no_notify: true,
      })) as { address: string };
      const run = await new PiIntegrationTest({
        testName: "open-forms-core",
        artifactsDir: testArtifactsDir(import.meta.filename, path.resolve(".tmp/test-runs")),
        cwd: root,
        rawMode: false,
        isolateUserResources: true,
        environment: {
          HC_SESSION: env.HC_SESSION,
          HC_SOCKET: env.HC_SOCKET,
          XDG_STATE_HOME: env.XDG_STATE_HOME,
          XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
          HC_TERMINAL_ID: terminal.address,
          HC_SCOPE: "",
          HC_TERMINAL_SOCKET: "",
        },
        extensions: [
          path.resolve("tests/integration/open-forms-core-fixture.ts"),
          path.resolve("integrations/herdr/src/index.ts"),
        ],
        timeoutMs: 60_000,
        tools: ["open_forms_core_probe"],
        conversation: [
          assistantMessage(
            [toolCall({ id: "probe", name: "open_forms_core_probe", arguments: {} })],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("Done.")]),
        ],
      }).run("Capture the Core snapshots.");
      expect(getToolExecution(run, "probe").isError).toBe(false);
      const result = JSON.parse(
        await readFile(path.join(root, "open-forms-result.json"), "utf8"),
      ) as { requests: number; observed: Array<string | null> };
      expect(result.requests).toBeGreaterThan(0);
      const snapshots = result.observed.map((value) =>
        value === null
          ? null
          : (JSON.parse(value) as { version: number; forms: Array<{ flowId: string }> }),
      );
      expect(
        snapshots.map(
          (value) => value?.forms.map((form: { flowId: string }) => form.flowId) ?? null,
        ),
      ).toEqual([["tool:first"], ["tool:first", "tool:second"], ["tool:second"], null]);
      expect(snapshots[0]).toEqual({
        version: 1,
        forms: [
          {
            flowId: "tool:first",
            title: "First",
            questions: 2,
            background: true,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      });
    } finally {
      client?.close();
      if (started) await exec("circus", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  90_000,
);
