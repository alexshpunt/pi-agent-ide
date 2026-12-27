import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { formatLineHashAnchor } from "pi-agent-text-anchor-line-hash/api/anchor";
import {
  assistantMessage,
  getToolExecution,
  getToolExecutionDetails,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { afterAll, describe, expect, test } from "vitest";

import { createExtensionSet } from "#integration/support/pi-runtime/extension-set.ts";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";

const extensions = createExtensionSet();
afterAll(() => extensions.dispose());

function call(name: string, id: string, arguments_: Record<string, unknown>) {
  return toolCall({ id, name, arguments: arguments_ });
}

function batchId(details: unknown): string | undefined {
  if (typeof details !== "object" || details === null || !("agenticIdeBatch" in details)) {
    return undefined;
  }

  const batch = details.agenticIdeBatch;
  return typeof batch === "object" &&
    batch !== null &&
    "batchId" in batch &&
    typeof batch.batchId === "string"
    ? batch.batchId
    : undefined;
}

describe("pi-agent-text-editor batch recovery", () => {
  test("resolves every same-file anchor against the original file", async () => {
    await withTempWorkspace(async (directory) => {
      const file = path.join(directory, "original-anchors.txt");
      const content = ["line-01", "line-02", "line-03", "line-04"].join("\n");
      await writeFile(file, content, "utf8");

      const result = await new PiIntegrationTest({
        artifactsDir: testArtifactsDir(expect.getState().testPath),
        testName: "text-editor-original-anchor-transaction",
        cwd: directory,
        extensions: extensions.paths,
        tools: ["insert"],
        conversation: [
          assistantMessage(
            [
              call("insert", "insert-first", {
                path: "original-anchors.txt",
                after: formatLineHashAnchor(content, 1),
                text: "NORMAL-INSERT-1\n",
              }),
              call("insert", "insert-second", {
                path: "original-anchors.txt",
                after: formatLineHashAnchor(content, 3),
                text: "NORMAL-INSERT-2\n",
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("done")]),
        ],
      }).run("Apply both inserts as one transaction");

      expect(getToolExecution(result, "insert-first").isError).toBe(false);
      expect(getToolExecution(result, "insert-second").isError).toBe(false);
      expect(batchId(getToolExecutionDetails(getToolExecution(result, "insert-first")))).toBe(
        batchId(getToolExecutionDetails(getToolExecution(result, "insert-second"))),
      );
      await expect(readFile(file, "utf8")).resolves.toBe(
        ["line-01", "NORMAL-INSERT-1", "line-02", "line-03", "NORMAL-INSERT-2", "line-04"].join(
          "\n",
        ),
      );
    });
  });

  test("applies mixed operations as one change set over a realistic original file", async () => {
    await withTempWorkspace(async (directory) => {
      const file = path.join(directory, "transaction.ts");
      const source = [
        "export function loadConfig() {",
        '    const mode = "development";',
        "    const retries = 2;",
        "    const timeout = 1_000;",
        "    const deprecated = true;",
        "    const endpoint = resolveEndpoint(mode);",
        "    const headers = createHeaders();",
        "    validateConfig({ mode, retries, timeout });",
        "    return { mode, retries, timeout, endpoint, headers };",
        "}",
      ].join("\n");
      await writeFile(file, source, "utf8");

      const result = await new PiIntegrationTest({
        artifactsDir: testArtifactsDir(expect.getState().testPath),
        testName: "text-editor-mixed-atomic-transaction",
        cwd: directory,
        extensions: extensions.paths,
        tools: ["insert", "replace", "delete", "copy"],
        conversation: [
          assistantMessage(
            [
              call("insert", "mixed-insert", {
                path: "transaction.ts",
                after: formatLineHashAnchor(source, 1),
                text: '    const env = process.env.NODE_ENV ?? "development";\n',
              }),
              call("replace", "mixed-replace", {
                path: "transaction.ts",
                at: formatLineHashAnchor(source, 3),
                // A line anchor selects the line with its line break; the text keeps it.
                text: "    const retries = 4;\n",
              }),
              call("delete", "mixed-delete", {
                path: "transaction.ts",
                at: formatLineHashAnchor(source, 5),
              }),
              call("copy", "mixed-copy", {
                path: "transaction.ts",
                at: formatLineHashAnchor(source, 7),
                targetAfter: formatLineHashAnchor(source, 9),
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("done")]),
        ],
      }).run("Apply the mixed text transaction");

      for (const callId of ["mixed-insert", "mixed-replace", "mixed-delete", "mixed-copy"]) {
        expect(getToolExecution(result, callId).isError).toBe(false);
      }

      await expect(readFile(file, "utf8")).resolves.toBe(
        [
          "export function loadConfig() {",
          '    const env = process.env.NODE_ENV ?? "development";',
          '    const mode = "development";',
          "    const retries = 4;",
          "    const timeout = 1_000;",
          "    const endpoint = resolveEndpoint(mode);",
          "    const headers = createHeaders();",
          "    validateConfig({ mode, retries, timeout });",
          "    return { mode, retries, timeout, endpoint, headers };",
          "    const headers = createHeaders();",
          "}",
        ].join("\n"),
      );
    });
  });

  test("applies every recoverable call against the original snapshots", async () => {
    await withTempWorkspace(async (directory) => {
      const firstFile = path.join(directory, "atomic-first.txt");
      const secondFile = path.join(directory, "atomic-second.txt");
      const firstContent = "alpha\nfirst\nsecond\nomega";
      const secondContent = "beta\nchange\nomega";
      const outdatedAnchor = formatLineHashAnchor("alpha\nfirst\noutdated\nomega", 3);
      await writeFile(firstFile, firstContent, "utf8");
      await writeFile(secondFile, secondContent, "utf8");

      const result = await new PiIntegrationTest({
        artifactsDir: testArtifactsDir(expect.getState().testPath),
        testName: "text-editor-stale-recovers-valid-transaction",
        cwd: directory,
        extensions: extensions.paths,
        tools: ["replace"],
        conversation: [
          assistantMessage(
            [
              call("replace", "atomic-first", {
                path: "atomic-first.txt",
                at: formatLineHashAnchor(firstContent, 2),
                text: "first-change\n",
              }),
              call("replace", "atomic-second", {
                path: "atomic-second.txt",
                at: formatLineHashAnchor(secondContent, 2),
                text: "second-change\n",
              }),
              call("replace", "atomic-stale", {
                path: "atomic-first.txt",
                at: outdatedAnchor,
                text: "must-not-apply",
              }),
              call("replace", "atomic-after-stale", {
                path: "atomic-second.txt",
                at: formatLineHashAnchor(secondContent, 3),
                text: "omega-change",
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("done")]),
        ],
      }).run("Apply every valid call around the stale anchor");

      expect(getToolExecution(result, "atomic-first").isError).toBe(false);
      expect(getToolExecution(result, "atomic-second").isError).toBe(false);
      expect(getToolExecution(result, "atomic-stale").isError).toBe(true);
      const staleDetails: unknown = getToolExecutionDetails(
        getToolExecution(result, "atomic-stale"),
      );
      expect(staleDetails).toHaveProperty("batchRecovery.state", "failed-not-applied");
      expect(getToolExecution(result, "atomic-after-stale").isError).toBe(false);

      await expect(readFile(firstFile, "utf8")).resolves.toBe("alpha\nfirst-change\nsecond\nomega");
      await expect(readFile(secondFile, "utf8")).resolves.toBe("beta\nsecond-change\nomega-change");
    });
  });
});
