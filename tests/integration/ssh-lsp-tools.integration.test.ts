import { PiIntegrationTest } from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { forceStandaloneIntegrationFile } from "#integration/support/pi-runtime/standalone.ts";
import { startSshFixture } from "#integration/support/ssh-fixture.ts";
import { SshBackend } from "#src/backend/ssh.ts";

const restore = forceStandaloneIntegrationFile();
afterAll(restore);

test("diagnostics of an SSH file come from the language server of its machine", async () => {
  // Every tool call makes several remote operations; reuse one SSH connection for them.
  const fixture = await startSshFixture(
    {},
    { PI_CODING_AGENT_DIR: "{workspace}/agent-home" },
    undefined,
    { multiplex: true },
  );
  const base = path.resolve(".tmp/ssh-lsp-tests");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  const backend = new SshBackend({
    id: "fixture",
    host: "fixture",
    workspace: fixture.workspace,
    configFile: fixture.config,
  });
  const project = `${fixture.workspace}/nested`;
  const root = `ssh://fixture${project}`;
  const note = `${root}/note.ts`;
  try {
    await backend.write(`${project}/note.ts`, Buffer.from('const label = "café";\n'), null);
    await backend.write(`${project}/reference.ts`, Buffer.from('const label = "second";\n'), null);
    const futureTimes = await backend.execute(
      "python3",
      [
        "-c",
        "import os,sys,time; t=time.time_ns()+86400000000000; [os.utime(p,ns=(t,t)) for p in sys.argv[1:]]",
        `${project}/note.ts`,
        `${project}/reference.ts`,
      ],
      project,
    );
    expect(futureTimes.exitCode).toBe(0);
    await backend.write(
      `${project}/server.py`,
      await readFile(path.resolve("tests/integration/fixtures/lsp-owner-server.py")),
      null,
    );
    await backend.write(
      `${project}/.pi/pi-agent-ide/lsp-servers.json`,
      Buffer.from(
        JSON.stringify({
          version: 1,
          servers: {
            owned: {
              command: ["python3", "{project}/server.py"],
              rootMarkers: [],
              languages: { typescript: { extensions: [".ts"] } },
              capabilities: ["diagnostics"],
            },
          },
        }),
      ),
      null,
    );
    await mkdir(path.join(cwd, ".pi/pi-agent-ide"), { recursive: true });
    await writeFile(
      path.join(cwd, ".pi/pi-agent-ide/ssh.json"),
      JSON.stringify({ targets: [backend.target] }),
    );
    await writeFile(
      path.join(cwd, ".pi/pi-agent-ide/extensions.json"),
      JSON.stringify({
        noAnimations: true,
        noPostProcessing: true,
        disabled: ["ide.ast", "ide.formatter", "ide.lint", "ide.debugger", "ide.terminal"],
      }),
    );
    const step = (id: string, name: string, args: Record<string, unknown>) =>
      assistantMessage([toolCall({ id, name, arguments: args })]);
    const run = await new PiIntegrationTest({
      testName: "ssh-lsp-diagnostics",
      artifactsDir: testArtifactsDir(import.meta.filename, path.resolve(".tmp/test-runs")),
      cwd,
      rawMode: false,
      isolateUserResources: true,
      extensions: [path.resolve("src/pi-agent-ide.ts")],
      tools: ["diagnostics", "read"],
      timeoutMs: 150_000,
      conversation: [
        step("start-diagnostics", "diagnostics", { path: note }),
        step("wait-diagnostics", "diagnostics", { path: note }),
        step("diagnostics", "diagnostics", { path: note }),
        step("diagnostic-view", "read", { path: note, views: ["diagnostics"] }),
        assistantMessage([text("Verified the owner contract.")]),
      ],
    }).run("Read the configured remote language server diagnostic snapshot.");
    expect(run.tuiRenderedOutput).toContain(note);
    const diagnostics = getToolResultText(run, "diagnostics");
    expect(getToolExecution(run, "diagnostics").isError, diagnostics).toBe(false);
    expect(diagnostics).toContain("Owned diagnostic snapshot");
    expect(diagnostics).toContain("python3");
    expect(getToolExecution(run, "diagnostic-view").isError).toBe(false);
    expect(getToolResultText(run, "diagnostic-view")).toContain("Owned diagnostic snapshot");
    expect((await backend.read(`${project}/note.ts`)).bytes.toString("utf8")).toBe(
      'const label = "café";\n',
    );
  } finally {
    await fixture.stop();
    await rm(cwd, { recursive: true, force: true });
  }
}, 180_000);
