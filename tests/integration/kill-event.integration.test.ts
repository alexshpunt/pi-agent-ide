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
const workspace = path.join(root, ".agents/tmp/kill-event-integration/workspace");

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

type Line =
  | { kind: "processes"; payload: { processes: { address: string }[] } }
  | { kind: "kill-result"; payload: { address: string; outcome: string } };

test.runIf(process.platform !== "win32")(
  "agent-ide:kill ends a running shell session off the model's turn, in RPC mode",
  async () => {
    await mkdir(workspace, { recursive: true });
    const result = await new PiIntegrationTest({
      testName: "kill-event-rpc",
      transport: "rpc",
      artifactsDir: testArtifactsDir(
        import.meta.filename,
        path.join(root, ".agents/tmp/test-runs"),
      ),
      cwd: workspace,
      extensions: [
        path.join(root, "src/plugins/pi-agent-ide-terminal/index.ts"),
        path.join(root, "tests/integration/fixtures/kill-event-driver.ts"),
      ],
      tools: ["bash"],
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "start",
              name: "bash",
              // Far longer than the test: only the kill can end it in time.
              arguments: { command: "sleep 300", background: true, name: "watcher" },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage(
          [toolCall({ id: "wait", name: "bash", arguments: { command: "sleep 3" } })],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Start a background command.");

    expect(getToolExecution(result, "start").isError).toBe(false);
    const lines = (await readFile(path.join(workspace, "kill-events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Line);

    const results = lines.flatMap((line) => (line.kind === "kill-result" ? [line.payload] : []));
    expect(results).toContainEqual(
      expect.objectContaining({ address: "shell:watcher", outcome: "stopped" }),
    );
    expect(results).toContainEqual({ version: 1, address: "shell:never-held", outcome: "unknown" });

    const lists = lines.flatMap((line) => (line.kind === "processes" ? [line.payload] : []));
    expect(lists.some((list) => list.processes.some((p) => p.address === "shell:watcher"))).toBe(
      true,
    );
    expect(lists.at(-1)?.processes).toEqual([]);
  },
  60_000,
);
