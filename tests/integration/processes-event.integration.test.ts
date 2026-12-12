import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import {
  assistantMessage,
  getToolExecution,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { afterEach, expect, test } from "vitest";

const root = path.resolve();
const workspace = path.join(root, ".agents/tmp/processes-event-integration/workspace");

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

test.runIf(process.platform !== "win32")(
  "publishes agent-ide:processes when a background terminal starts and ends, in RPC mode",
  async () => {
    await mkdir(workspace, { recursive: true });
    const result = await new PiIntegrationTest({
      testName: "processes-event-rpc",
      transport: "rpc",
      artifactsDir: testArtifactsDir(
        import.meta.filename,
        path.join(root, ".agents/tmp/test-runs"),
      ),
      cwd: workspace,
      extensions: [
        path.join(root, "src/plugins/pi-agent-ide-terminal/index.ts"),
        path.join(root, "tests/integration/fixtures/processes-event-observer.ts"),
      ],
      tools: ["bash", "request_processes"],
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "start",
              name: "bash",
              arguments: { command: "sleep 3", background: true, name: "watcher" },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([toolCall({ id: "request", name: "request_processes", arguments: {} })], {
          stopReason: "toolUse",
        }),
        assistantMessage(
          [toolCall({ id: "wait", name: "bash", arguments: { command: "sleep 4" } })],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Start a background command.");

    expect(getToolExecution(result, "start").isError).toBe(false);
    const events = (await readFile(path.join(workspace, "process-events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            version: number;
            processes: {
              address: string;
              kind: string;
              status: string;
              cwd?: string;
              startedAt?: number;
            }[];
          },
      );

    const running = events.find((event) => event.processes.length > 0);
    expect(running?.version).toBe(1);
    expect(running?.processes).toHaveLength(1);
    expect(running?.processes[0]).toMatchObject({
      address: "shell:watcher",
      kind: "terminal",
      status: "running",
    });
    expect(running?.processes[0]?.cwd).toBeTypeOf("string");
    expect(running?.processes[0]?.startedAt).toBeTypeOf("number");
    expect(getToolExecution(result, "request").isError).toBe(false);
    const lateEvents = (await readFile(path.join(workspace, "late-process-events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(lateEvents[0]).toEqual(running);
    expect(events.at(-1)?.processes).toEqual([]);
  },
  60_000,
);
