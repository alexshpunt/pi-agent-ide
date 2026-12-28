import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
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
import { startSshFixture } from "#integration/support/ssh-fixture.ts";

const restore = forceStandaloneIntegrationFile();
afterAll(restore);

test("real Pi reload retains completed local and SSH terminals and their running sibling until explicit deletion", async () => {
  const fixture = await startSshFixture();
  const base = path.resolve(".tmp/ssh-terminal-reload-tests");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  try {
    await mkdir(path.join(cwd, ".pi/pi-agent-ide"), { recursive: true });
    await writeFile(
      path.join(cwd, ".pi/pi-agent-ide/extensions.json"),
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
    await writeFile(
      path.join(cwd, ".pi/pi-agent-ide/ssh.json"),
      JSON.stringify({
        targets: [
          {
            id: "fixture",
            host: "fixture",
            workspace: fixture.workspace,
            configFile: fixture.config,
          },
        ],
      }),
    );
    const remoteCwd = `ssh://fixture${fixture.workspace}`;
    const call = (id: string, name: string, args: Record<string, unknown>) =>
      assistantMessage([toolCall({ id, name, arguments: args })]);
    const run = await new PiIntegrationTest({
      testName: "ssh-terminal-reload",
      artifactsDir: testArtifactsDir(import.meta.filename, path.resolve(".tmp/test-runs")),
      cwd,
      rawMode: false,
      isolateUserResources: true,
      extensions: [
        path.resolve("src/pi-agent-ide.ts"),
        path.resolve("tests/integration/support/terminal-reload-extension.ts"),
      ],
      tools: ["bash", "tmux"],
      timeoutMs: 60_000,
      conversation: [
        call("local", "bash", {
          command: "printf 'LOCAL-HISTORY\\n'; seq 1 200; printf 'LOCAL-RETAINED-COMPLETE\\n'",
          name: "local",
        }),
        call("remote", "bash", {
          command: "printf 'REMOTE-HISTORY\\n'; seq 1 200; printf 'REMOTE-RETAINED-COMPLETE\\n'",
          cwd: remoteCwd,
          name: "remote",
        }),
        call("live", "bash", {
          command:
            "printf 'REMOTE-LIVE-START\\n'; while [ ! -e release ]; do sleep 0.02; done; printf 'REMOTE-LIVE-COMPLETE\\n'",
          cwd: remoteCwd,
          background: true,
          name: "live",
        }),
        assistantMessage([text("The three terminal sessions are ready for reload.")]),
        call("read-local", "tmux", { command: "capture-pane -p -S - -t local" }),
        call("read-remote", "tmux", { command: "capture-pane -p -S - -t remote" }),
        call("read-live", "tmux", { command: "capture-pane -p -t live" }),
        call("sessions", "tmux", { command: "list-sessions" }),
        call("release", "bash", { command: "touch release", cwd: remoteCwd }),
        call("finished-live", "tmux", { command: "wait-for-text -t live REMOTE-LIVE-COMPLETE" }),
        call("exit-live", "tmux", { command: "wait-for-exit -t live" }),
        assistantMessage([text("The sessions survived reload.")]),
      ],
    }).run("/terminal-lifecycle");
    for (const id of [
      "local",
      "remote",
      "live",
      "read-local",
      "read-remote",
      "read-live",
      "sessions",
      "release",
      "finished-live",
      "exit-live",
    ])
      expect(getToolExecution(run, id).isError, id).toBe(false);
    for (const [id, prefix] of [
      ["read-local", "LOCAL"],
      ["read-remote", "REMOTE"],
    ] as const) {
      expect(getToolResultText(run, id)).toContain(`${prefix}-HISTORY`);
      expect(getToolResultText(run, id)).toContain(`${prefix}-RETAINED-COMPLETE`);
    }
    expect(getToolResultText(run, "read-live")).toContain("REMOTE-LIVE-START");
    expect(getToolResultText(run, "sessions")).toContain("live");
    expect(getToolResultText(run, "finished-live")).toContain("REMOTE-LIVE-COMPLETE");
    expect(getToolResultText(run, "exit-live")).toMatch(/^0$/mu);
    expect(run.tuiRenderedOutput).toContain("REMOTE-RETAINED-COMPLETE");
    expect(await readFile(path.join(cwd, "terminal-reloaded.json"), "utf8")).toBe(
      JSON.stringify({ reason: "reload" }),
    );
  } finally {
    await fixture.stop();
    await rm(cwd, { recursive: true, force: true });
  }
}, 70000);
