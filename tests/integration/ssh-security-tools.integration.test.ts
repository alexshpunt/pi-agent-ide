import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { runScripts } from "#integration/support/run-script.ts";
import { SshBackend } from "agent-ide-axi/backend/ssh";
import { startSshPrivateDiagnosticFixture } from "./support/ssh-private-diagnostic-fixture.ts";

test("ordinary and native tools keep private SSH diagnostics out of agent and TUI results without hiding requested application content", async () => {
  const fixture = await startSshPrivateDiagnosticFixture();
  const base = path.resolve(".tmp/ssh-security-tools");
  await mkdir(base, { recursive: true });
  const cwd = await mkdtemp(path.join(base, "workspace-"));
  const allowed = { ...fixture.target, id: "allowed", configFile: fixture.config };
  const backend = new SshBackend(allowed);
  const file = `${fixture.workspace}/application.txt`;
  const applicationCanary = "LPT149_REQUESTED_APPLICATION_CONTENT";
  const original = Buffer.from(`Requested café ${applicationCanary}\n`);
  const source = `ssh://${fixture.target.id}${file}`;
  try {
    await backend.write(file, original, null);
    const { run, outputs, failed } = await runScripts({
      testFile: import.meta.filename,
      cwd,
      disabled: ["ide.lsp", "ide.formatter", "ide.lint"],
      targets: [fixture.target, allowed],
      scripts: [
        `for (const work of [
  () => read(${JSON.stringify(source)}),
  () => write(${JSON.stringify(source)}, "Must not change\\n"),
  () => read("ssh://not-configured${file}"),
]) await work().then(value => text("DONE " + value), error => text("STOP " + error.message));
text(await read("ssh://allowed${file}"));`,
      ],
    });
    const output = outputs[0] ?? "";
    expect(failed, output).toEqual([false]);
    const refusals = [...output.matchAll(/^STOP (.*)$/gmu)].map((match) => match[1]);
    expect(refusals, output).toHaveLength(3);
    for (const refusal of refusals.slice(0, 2)) expect(refusal).toContain("TRANSPORT_FAILED");
    expect(output).toContain(applicationCanary);
    expect(output).not.toContain(fixture.canary);
    expect(run.tuiRenderedOutput).not.toContain(fixture.canary);
    expect(run.tuiRenderedOutput).not.toContain("Sensitive transport diagnostic");
    expect(await readFile(file)).toEqual(original);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await fixture.stop();
  }
}, 40_000);
