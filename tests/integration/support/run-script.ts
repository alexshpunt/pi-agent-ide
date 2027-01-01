import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";

import type { SshTarget } from "agent-ide-axi/backend/ssh";

export interface ScriptRun {
  /** The scripts of the model, one Codemode call for each. */
  readonly scripts: readonly string[];
  readonly cwd: string;
  readonly testFile: string;
  /** Files that exist before the run, by their path from `cwd`. */
  readonly files?: Readonly<Record<string, string>>;
  readonly disabled?: readonly string[];
  /** The machines that `ssh://` addresses can name. */
  readonly targets?: readonly SshTarget[];
  readonly extensions?: readonly string[];
  readonly environment?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

/** Runs Codemode scripts in a real Pi with the complete IDE extension. */
export async function runScripts({
  scripts,
  cwd,
  testFile,
  files = {},
  disabled = [],
  targets = [],
  extensions = [],
  environment,
  timeoutMs = 90_000,
}: ScriptRun) {
  const settings = {
    ".pi/pi-agent-ide/extensions.json": JSON.stringify({ disabled }),
    ...(targets.length === 0 ? {} : { ".pi/pi-agent-ide/ssh.json": JSON.stringify({ targets }) }),
  };
  for (const [file, content] of Object.entries({ ...settings, ...files })) {
    await mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
    await writeFile(path.join(cwd, file), content);
  }
  const run = await new PiIntegrationTest({
    testName: path.basename(testFile, ".integration.test.ts"),
    artifactsDir: testArtifactsDir(testFile),
    cwd,
    rawMode: false,
    isolateUserResources: true,
    extensions: [
      path.resolve("src/pi-agent-ide.ts"),
      "builtin:codemode",
      ...extensions.map((file) => path.resolve(file)),
    ],
    tools: ["read", "edit", "bash", "powershell", "tmux", "lsp", "codemode"],
    timeoutMs,
    ...(environment === undefined ? {} : { environment }),
    conversation: [
      ...scripts.map((code, index) =>
        assistantMessage(
          [toolCall({ id: `script-${index}`, name: "codemode", arguments: { code } })],
          { stopReason: "toolUse" },
        ),
      ),
      assistantMessage([text("Done.")]),
    ],
  }).run("Do the work");
  return {
    run,
    outputs: scripts.map((_, index) => getToolResultText(run, `script-${index}`)),
    failed: scripts.map((_, index) => getToolExecution(run, `script-${index}`).isError),
  };
}
