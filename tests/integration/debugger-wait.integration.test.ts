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
import { expect, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";

// The program waits for files the script creates, so it passes each debugger wait on purpose.
const program = `import os
import time

with open("pid", "w") as pid:
    pid.write(str(os.getpid()))
ready = 1
while not os.path.exists("go"):
    time.sleep(0.1)
value = 2
while not os.path.exists("never"):
    time.sleep(0.1)
`;

const script = `
const open = async (breakpoints) => {
  const created = await tools.debug({ backend: "native", adapter: "debugpy", program: "slow.py" });
  const session = /debug:[a-f\\d]{12}/u.exec(String(created))[0];
  for (const line of breakpoints)
    await tools.insert({ path: session + "/source", text: "breakpoint", after: line });
  return session;
};
const state = async (path) => (await tools.read({ path })).text;
const act = async (path, command) => String(await tools.insert({ path, text: command }));
const output = async (command) => (await tools.bash({ command })).output;
const alive = "sleep 1; kill -0 $(cat pid) 2>/dev/null && echo alive || echo gone";

const first = await open(["ready = 1", "value = 2"]);
const started = await act(first, "start");
const continued = await act(first, "continue");
const running = await state(first);
await output("touch go; sleep 3");
const stoppedLater = await state(first);
const continuedAgain = await act(first, "continue");
const programBeforeDelete = await output(alive);
await tools.delete({ path: first });
const programAfterDelete = await output(alive);

await output("rm go pid");
const second = await open(["value = 2"]);
const slowStart = await act(second, "start");
const programAfterStart = await output(alive);
const afterSlowStart = await state(second);
await output("touch go; sleep 3");
const slowStartStopped = await state(second);
await tools.delete({ path: second });

return {
  started, continued, running, stoppedLater, continuedAgain, programBeforeDelete,
  programAfterDelete, slowStart, programAfterStart, afterSlowStart, slowStartStopped,
};
`;

test("a program that does not stop within the wait stays debuggable", async () => {
  await withTempWorkspace(async (cwd) => {
    await mkdir(path.join(cwd, ".pi/pi-agent-ide"), { recursive: true });
    await writeFile(
      path.join(cwd, ".pi/settings.json"),
      JSON.stringify({ codemode: { mode: "on" } }),
    );
    await writeFile(
      path.join(cwd, ".pi/pi-agent-ide/extensions.json"),
      JSON.stringify({ disabled: ["ide.lsp", "ide.lint"] }),
    );
    await writeFile(path.join(cwd, "slow.py"), program);
    const run = await new PiIntegrationTest({
      testName: "debugger-wait",
      artifactsDir: testArtifactsDir(import.meta.filename),
      rawMode: false,
      cwd,
      extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
      tools: ["read", "insert", "delete", "debug", "bash", "codemode", "tool_search"],
      conversation: [
        assistantMessage(
          [toolCall({ id: "script", name: "codemode", arguments: { code: script } })],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
      timeoutMs: 200_000,
    }).run("Debug a program that runs longer than the debugger waits");

    const execution = getToolExecution(run, "script");
    const output = getToolResultText(run, "script");
    expect(execution.isError, output).toBe(false);
    const result = JSON.parse(
      output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1),
    ) as Record<string, string>;

    expect(result.started, output).toContain("Status: stopped");
    expect(result.continued, output).toContain("Status: running");
    expect(result.running, output).toContain("Status: running");
    expect(result.stoppedLater, output).toContain("Status: stopped");
    expect(result.continuedAgain, output).toContain("Status: running");
    expect(result.programBeforeDelete, output).toContain("alive");
    expect(result.programAfterDelete, output).toContain("gone");

    expect(result.slowStart, output).toContain("Status: running");
    expect(result.programAfterStart, output).toContain("alive");
    expect(result.afterSlowStart, output).toContain("Status: running");
    expect(result.slowStartStopped, output).toContain("Status: stopped");
  });
}, 240_000);
