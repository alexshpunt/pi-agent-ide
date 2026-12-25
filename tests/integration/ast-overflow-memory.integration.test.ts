import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolExecutionDetails,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";

test("a large C++ overview does not retain the parser's linear memory", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "ast-overflow-memory-"));
  const source = Array.from(
    { length: 3500 },
    (_, i) =>
      `long long function_${i}(long long value) {\n${"  value = value * 37 + 41;\n".repeat(15)}  return value;\n}\n`,
  ).join("\n");
  const call = (id: string, name: string, args: Record<string, unknown>) =>
    assistantMessage(
      [
        toolCall({
          id,
          name,
          arguments: args,
          chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER },
        }),
      ],
      { stopReason: "toolUse" },
    );
  try {
    await writeFile(path.join(cwd, "large.cpp"), source);
    const run = await new PiIntegrationTest({
      testName: "ast-overflow-memory",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      transport: "rpc",
      environment: { JITI_DEBUG: "1" },
      timeoutMs: 180_000,
      extensions: [
        path.resolve("src/pi-agent-ide.ts"),
        path.resolve("tests/integration/fixtures/ast-memory-probe.ts"),
      ],
      tools: ["read", "ast_memory_probe"],
      conversation: [
        call("before", "ast_memory_probe", {}),
        call("overview", "read", { path: "large.cpp" }),
        call("after", "ast_memory_probe", {}),
        assistantMessage([
          text("Done", { chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER } }),
        ]),
      ],
    }).run("Inspect the source.");
    expect(getToolExecution(run, "overview").isError).toBe(false);
    expect(getToolExecutionDetails(getToolExecution(run, "overview"))).toMatchObject({
      resolvedBy: "ast-overflow",
    });
    const before = Number(getToolResultText(run, "before"));
    const after = Number(getToolResultText(run, "after"));
    expect(Number.isFinite(before) && Number.isFinite(after)).toBe(true);
    expect(after - before).toBeLessThan(50 * 1024 * 1024);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 200_000);
