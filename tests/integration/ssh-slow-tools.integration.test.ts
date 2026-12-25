import { appendFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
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

test("cold SSH file tools complete when SSH configuration is slow", async () => {
  const fixture = await startSshFixture();
  await appendFile(fixture.config, 'Match exec "sleep 3"\n');
  const cwd = await mkdtemp(path.join(fixture.root, "pi-workspace-"));
  const remote = `ssh://fixture${fixture.workspace}`;
  const calls = [
    { id: "write", name: "write", arguments: { path: `${remote}/first.txt`, content: "hello\n" } },
    { id: "read", name: "read", arguments: { path: `${remote}/first.txt` } },
    {
      id: "copy",
      name: "copy",
      arguments: { path: `${remote}/first.txt`, target: `${remote}/copy.txt` },
    },
    {
      id: "move",
      name: "move",
      arguments: { path: `${remote}/copy.txt`, target: `${remote}/moved.txt` },
    },
    { id: "delete", name: "delete", arguments: { path: `${remote}/first.txt` } },
  ];
  try {
    await mkdir(path.join(cwd, ".pi/pi-agent-ide"), { recursive: true });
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
          "ide.diagnostics",
          "ide.debugger",
          "ide.terminal",
        ],
      }),
    );
    const run = await new PiIntegrationTest({
      testName: "ssh-slow-file-tools",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [path.resolve("src/pi-agent-ide.ts")],
      tools: ["read", "write", "copy", "move", "delete"],
      timeoutMs: 120_000,
      conversation: [
        ...calls.map((call) => assistantMessage([toolCall(call)], { stopReason: "toolUse" })),
        assistantMessage([text("Done.")]),
      ],
    }).run("Use the remote file tools.");
    for (const call of calls)
      expect(getToolExecution(run, call.id).isError, getToolResultText(run, call.id)).toBe(false);
    expect(getToolResultText(run, "read")).toContain("hello");
    await expect(readFile(path.join(fixture.workspace, "moved.txt"), "utf8")).resolves.toBe(
      "hello\n",
    );
    await expect(readFile(path.join(fixture.workspace, "first.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(readFile(path.join(fixture.workspace, "copy.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await fixture.stop();
  }
}, 150_000);
