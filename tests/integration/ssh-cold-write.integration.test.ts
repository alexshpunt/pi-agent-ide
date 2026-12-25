import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  assistantMessage,
  getToolExecution,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { forceStandaloneIntegrationFile } from "#integration/support/pi-runtime/standalone.ts";
import { startSshFixture } from "#integration/support/ssh-fixture.ts";

const restore = forceStandaloneIntegrationFile();
afterAll(restore);

test("a cold small write and formatter discovery use one SSH process", async () => {
  const fixture = await startSshFixture();
  const base = path.resolve(".tmp/ssh-cold-write");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  const bin = path.join(cwd, "bin");
  const calls = path.join(cwd, "ssh-calls");
  const source = `ssh://fixture${fixture.workspace}/note.txt`;
  try {
    await mkdir(bin);
    await writeFile(
      path.join(bin, "ssh"),
      '#!/bin/sh\nprintf "call\\n" >> "$SSH_CALL_LOG"\nexec /usr/bin/ssh "$@"\n',
    );
    await chmod(path.join(bin, "ssh"), 0o755);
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
    const run = await new PiIntegrationTest({
      testName: "ssh-cold-write",
      artifactsDir: testArtifactsDir(import.meta.filename, path.resolve(".tmp/test-runs")),
      cwd,
      isolateUserResources: true,
      extensions: [path.resolve("src/pi-agent-ide.ts")],
      tools: ["write"],
      environment: { PATH: `${bin}:${process.env.PATH ?? ""}`, SSH_CALL_LOG: calls },
      conversation: [
        assistantMessage([
          toolCall({ id: "write", name: "write", arguments: { path: source, content: "probe\n" } }),
        ]),
        assistantMessage([text("Done")]),
      ],
      timeoutMs: 60000,
    }).run("Write the file.");
    expect(getToolExecution(run, "write").isError).toBe(false);
    expect(await readFile(path.join(fixture.workspace, "note.txt"), "utf8")).toBe("probe\n");
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(1);
  } finally {
    await fixture.stop();
    await rm(cwd, { recursive: true, force: true });
  }
}, 70000);

test("read and whole-file copy reuse the same SSH worker", async () => {
  const fixture = await startSshFixture();
  const base = path.resolve(".tmp/ssh-cold-write");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  const bin = path.join(cwd, "bin");
  const calls = path.join(cwd, "ssh-calls");
  const source = `ssh://fixture${fixture.workspace}/source.txt`;
  const target = `ssh://fixture${fixture.workspace}/copy.txt`;
  try {
    await writeFile(path.join(fixture.workspace, "source.txt"), "copy probe\n");
    await mkdir(bin);
    await writeFile(
      path.join(bin, "ssh"),
      '#!/bin/sh\nprintf "call\\n" >> "$SSH_CALL_LOG"\nexec /usr/bin/ssh "$@"\n',
    );
    await chmod(path.join(bin, "ssh"), 0o755);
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
    const run = await new PiIntegrationTest({
      testName: "ssh-read-copy-reuse",
      artifactsDir: testArtifactsDir(import.meta.filename, path.resolve(".tmp/test-runs")),
      cwd,
      isolateUserResources: true,
      extensions: [path.resolve("src/pi-agent-ide.ts")],
      tools: ["read", "copy"],
      environment: { PATH: `${bin}:${process.env.PATH ?? ""}`, SSH_CALL_LOG: calls },
      conversation: [
        assistantMessage([toolCall({ id: "read", name: "read", arguments: { path: source } })]),
        assistantMessage([
          toolCall({ id: "copy", name: "copy", arguments: { path: source, target } }),
        ]),
        assistantMessage([text("Done")]),
      ],
      timeoutMs: 60000,
    }).run("Read and copy the file.");
    expect(getToolExecution(run, "read").isError).toBe(false);
    expect(getToolExecution(run, "copy").isError).toBe(false);
    expect(await readFile(path.join(fixture.workspace, "copy.txt"), "utf8")).toBe("copy probe\n");
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(1);
  } finally {
    await fixture.stop();
    await rm(cwd, { recursive: true, force: true });
  }
}, 70000);
