import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test/base";
import { currentIde } from "./fixtures/current-ide.ts";

const extension = path.join(path.dirname(import.meta.dirname), "src/index.ts");

export interface ScriptRun {
  readonly testName: string;
  readonly testFile: string;
  readonly cwd: string;
  readonly script: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

/** Runs one Codemode script in a real Pi with the IDE and the agent data extension. */
export async function runScript({
  testName,
  testFile,
  cwd,
  script,
  environment,
  timeoutMs = 90_000,
}: ScriptRun): Promise<{ output: string; failed: boolean }> {
  const ide = await currentIde();
  const run = await new PiIntegrationTest({
    testName,
    artifactsDir: testArtifactsDir(testFile),
    cwd,
    isolateUserResources: true,
    environment,
    extensions: [ide.extension, extension, "builtin:codemode"],
    timeoutMs,
    conversation: [
      assistantMessage(
        [toolCall({ id: "script", name: "codemode", arguments: { code: script } })],
        {
          stopReason: "toolUse",
        },
      ),
      assistantMessage([text("Done.")]),
    ],
  }).run("Do the work.");
  await ide.record(run.artifacts.directory);
  return {
    output: getToolResultText(run, "script"),
    failed: getToolExecution(run, "script").isError === true,
  };
}
