import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  assistantMessage,
  getToolExecution,
  getToolExecutionDetails,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";

it.skipIf(process.platform === "win32")(
  "uses node-pty when Core cannot be reached",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-fallback-"));
    try {
      const result = await new PiIntegrationTest({
        testName: "core-fallback",
        artifactsDir: testArtifactsDir(import.meta.filename, path.resolve(".tmp/test-runs")),
        cwd: root,
        isolateUserResources: true,
        rawMode: false,
        extensions: [path.resolve("src/pi-agent-ide.ts")],
        tools: ["bash"],
        environment: {
          HC_TERMINAL_ID: "t-nonexistent",
          HC_SOCKET: path.join(root, "missing.sock"),
          HC_SESSION: "unavailable-core-test",
          SHELL: "/bin/bash",
        },
        conversation: [
          assistantMessage([
            toolCall({
              id: "fallback",
              name: "bash",
              arguments: { command: "printf fallback-pty-ok" },
            }),
          ]),
          assistantMessage([text("Done.")]),
        ],
      }).run("Run the terminal command.");
      const execution = getToolExecution(result, "fallback");
      expect(execution.isError, getToolResultText(result, "fallback")).toBe(false);
      expect(getToolResultText(result, "fallback")).toContain("fallback-pty-ok");
      const details = getToolExecutionDetails(execution) as {
        status: string;
        exitCode: number;
        pid?: number;
      };
      expect(details).toMatchObject({ status: "completed", exitCode: 0 });
      expect(typeof details.pid).toBe("number");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
