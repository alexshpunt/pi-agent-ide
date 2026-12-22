import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test } from "vitest";

import { assistantMessage, PiIntegrationTest, testArtifactsDir, text } from "pi-coding-agent-test";

/** The error notices an RPC client, such as GUI v2, receives from a real Pi. */
async function errorNotices(testName: string, extension: string): Promise<string[]> {
  const cwd = await mkdtemp(path.join(tmpdir(), "ide-rpc-problems-"));
  try {
    const result = await new PiIntegrationTest({
      testName,
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      extensions: [path.resolve(extension)],
      tools: [],
      isolateUserResources: true,
      transport: "rpc",
      conversation: [assistantMessage([text("Ready")])],
    }).run("Hello");
    // In RPC mode the terminal output is the JSONL protocol stream.
    return result.terminalOutput
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map(
        (line) =>
          JSON.parse(line) as {
            type?: string;
            method?: string;
            notifyType?: string;
            message?: string;
          },
      )
      .filter(
        (event) =>
          event.type === "extension_ui_request" &&
          event.method === "notify" &&
          event.notifyType === "error",
      )
      .map((event) => event.message ?? "");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("RPC mode sends one error notice that names the module that failed to load and why", async () => {
  const notices = await errorNotices(
    "problem-report-rpc-unloadable",
    "tests/integration/composite/support/unloadable-terminal-ide.ts",
  );
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("Terminal");
  expect(notices[0]).toContain("fixture-dependency");
  expect(notices[0]).toContain("https://github.com/alexshpunt/pi-agent-ide/issues");
}, 120_000);

test("RPC mode sends no problem notice when every module loads", async () => {
  expect(await errorNotices("problem-report-rpc-loaded", "src/pi-agent-ide.ts")).toEqual([]);
}, 120_000);
