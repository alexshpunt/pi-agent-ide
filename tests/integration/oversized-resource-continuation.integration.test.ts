import path from "node:path";
import { expect, test } from "vitest";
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
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";

test("a resource page's hidden bytes and its own continuation remain reachable in Pi", async () => {
  await withTempWorkspace(async (cwd) => {
    const shown = "Lines 1-1:";
    const page = `${shown}\n${"x".repeat(65_536)}\nNext: fixture:next`;
    const offsets = Array.from(
      { length: Math.ceil((Buffer.byteLength(page) - shown.length) / 4096) },
      (_, index) => shown.length + index * 4096,
    );
    const run = await new PiIntegrationTest({
      testName: "oversized-resource-continuation",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      rawMode: false,
      isolateUserResources: true,
      extensions: [
        path.resolve("tests/integration/fixtures/issued-reference-provider.ts"),
        path.resolve("src/pi-agent-ide.ts"),
        path.resolve("tests/integration/fixtures/oversized-resource.ts"),
      ],
      tools: ["read"],
      conversation: [
        assistantMessage([
          toolCall({ id: "page", name: "read", arguments: { path: "fixture:page" } }),
        ]),
        ...offsets.map((offset, index) =>
          assistantMessage([
            toolCall({
              id: `bytes-${index}`,
              name: "read",
              arguments: { path: "raw:fixture-latest", offset, limit: 4096 },
            }),
          ]),
        ),
        assistantMessage([
          toolCall({ id: "next", name: "read", arguments: { path: "fixture:next" } }),
        ]),
        assistantMessage([text("Done.")]),
      ],
    }).run("Recover a truncated resource page before continuing.");
    const first = getToolResultText(run, "page");
    expect(first).toContain("Next: fixture:next");
    expect(first.indexOf("raw:")).toBeLessThan(first.indexOf("Next: fixture:next"));
    expect(first).toMatch(/offset=10\s+and limit=4096/u);
    for (const [index, offset] of offsets.entries()) {
      const id = `bytes-${index}`;
      expect(getToolExecution(run, id).isError, getToolResultText(run, id)).toBe(false);
      expect(getToolExecutionDetails(getToolExecution(run, id))).toMatchObject({
        resolvedBy: "raw",
        byteOffset: offset,
        byteLength: Math.min(4096, Buffer.byteLength(page) - offset),
      });
    }
    expect(getToolResultText(run, "next")).toContain("following page");
  });
}, 60_000);
