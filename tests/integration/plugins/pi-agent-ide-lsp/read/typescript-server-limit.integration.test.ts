import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
  PiIntegrationTest,
  PiRun,
  assistantMessage,
  getToolExecution,
  getToolResultText,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";

test("an edit in another project succeeds while the only TypeScript server slot is in use", async () => {
  const root = path.resolve(".agents/tmp/typescript-server-limit");
  await mkdir(root, { recursive: true });
  const workspace = await mkdtemp(path.join(root, "workspace-"));
  // Sibling projects, as two checkouts are: each gets a server of its own.
  const [cwd, other] = [path.join(workspace, "first"), path.join(workspace, "second")];
  // The servers of this machine are counted in the temporary directory; a short one of its own
  // keeps other runs out of the count and the socket path within the system limit.
  const temporary = await mkdtemp(path.join(os.tmpdir(), "lsp-limit-"));
  const call = (id: string, name: string, args: Record<string, unknown>) =>
    assistantMessage([toolCall({ id, name, arguments: args })], { stopReason: "toolUse" });
  try {
    for (const project of [cwd, other]) {
      await mkdir(path.join(project, ".pi/pi-agent-ide"), { recursive: true });
      await writeFile(
        path.join(project, ".pi/pi-agent-ide/extensions.json"),
        JSON.stringify({ preferences: { "lsp.typescript.max-instances": "1" } }),
      );
      await writeFile(
        path.join(project, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["value.ts"] }),
      );
      await writeFile(path.join(project, "value.ts"), 'export const value: number = "bad";\n');
    }
    const result = await new PiIntegrationTest({
      testName: "typescript-server-limit",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      extensions: [path.resolve("src/pi-agent-ide.ts")],
      tools: ["bash", "diagnostics", "replace"],
      environment: { TMPDIR: temporary, PI_AGENT_IDE_LSP_LINGER_MS: "100" },
      conversation: [
        call("holder", "diagnostics", { path: "value.ts" }),
        call("edit", "replace", { path: path.join(other, "value.ts"), at: '"bad"', text: "0" }),
        // Automatic diagnostics are delivered in batches, 5 seconds after the first finding.
        call("wait", "bash", { command: "sleep 7" }),
        call("refused", "diagnostics", { path: path.join(other, "value.ts") }),
        assistantMessage([text("Done")]),
      ],
    }).run("Check the first project, then fix and check the second one.");

    for (const id of ["holder", "edit", "wait", "refused"])
      expect(getToolExecution(result, id).isError, getToolResultText(result, id)).not.toBe(true);
    expect(getToolResultText(result, "holder")).toContain("typescript-language-server:2322");
    expect(await readFile(path.join(other, "value.ts"), "utf8")).toContain("= 0;");
    const refused = getToolResultText(result, "refused");
    expect(refused).toContain("lsp.typescript.max-instances");
    // The harness runs the session in a copy of `cwd`; that folder holds the slot.
    expect(refused).toContain(result.state?.cwd ?? "no session state");
    // The edit itself is told, before anything asks for the second file's diagnostics.
    const { session } = await PiRun.open(result.artifacts.run);
    const beforeAsking = (session ?? "").split('"toolCallId":"refused"')[0] ?? "";
    const told = beforeAsking
      .split("\n")
      .filter((line) => line.includes('"customType":"ide-diagnostics"'));
    expect(told.join("\n")).toContain("lsp.typescript.max-instances");
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
}, 120_000);
