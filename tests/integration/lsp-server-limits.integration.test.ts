import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import {
  enableNativeCodemode,
  withTempWorkspace,
} from "#integration/support/pi-runtime/fixtures.ts";

const SESSIONS = 3;
const ROUNDS = 3;
const MAX_INSTANCES = 2;

/**
 * Three Pi sessions, each in its own project, use a fake `rust-analyzer` at the same time. The
 * machine-wide limit keeps at most two of them alive, and every request is still answered.
 */
test("three Pi sessions never run more than two rust-analyzer servers at once", async () => {
  // Short paths: the host sockets live under this TMPDIR and socket paths are limited to ~100 bytes.
  const base = await mkdtemp(path.join(os.tmpdir(), "ralim-"));
  try {
    const id = path.basename(base).slice("ralim-".length).toLowerCase();
    // Own socket directory: this test never meets the hosts of another Pi on the machine.
    const tmp = path.join(base, "t");
    await mkdir(tmp, { recursive: true });
    const serverCopy = path.join(base, `ra-${id}-server.py`);
    await copyFile(path.resolve("tests/integration/fixtures/lsp-owner-server.py"), serverCopy);
    const startLog = path.join(base, "starts.log");
    const executable = path.join(base, "rust-analyzer");
    await writeFile(
      executable,
      `#!/bin/sh\necho $$ >> "${startLog}"\nexec python3 "${serverCopy}"\n`,
    );
    await chmod(executable, 0o755);

    const outcomes = await Promise.all(
      Array.from({ length: SESSIONS }, (_, index) => withSession(index, id, executable, tmp)),
    );

    for (const outcome of outcomes) {
      // Each request found `label`, including those of a server that another session evicted.
      expect(outcome.served, outcome.report).toBe(ROUNDS);
      for (const live of outcome.counts) expect(live).toBeLessThanOrEqual(MAX_INSTANCES);
    }
    const starts = (await readFile(startLog, "utf8")).trim().split("\n").length;
    expect(starts).toBeGreaterThanOrEqual(SESSIONS);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}, 180_000);

async function withSession(
  index: number,
  id: string,
  executable: string,
  tmp: string,
): Promise<{ served: number; counts: number[]; report: string }> {
  return withTempWorkspace(async (cwd) => {
    await enableNativeCodemode(cwd);
    await writeFile(path.join(cwd, "note.ts"), 'const label = "café";\n');
    const configDir = path.join(cwd, ".pi/pi-agent-ide");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, "lsp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: {
          "rust-analyzer": {
            command: [executable],
            rootMarkers: [],
            languages: { typescript: { extensions: [".ts"] } },
            capabilities: [],
          },
        },
      }),
    );
    const callId = `limits-${index}`;
    const run = await new PiIntegrationTest({
      testName: `lsp-server-limits-${index}`,
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      environment: { TMPDIR: tmp, PI_AGENT_IDE_LSP_LINGER_MS: "0" },
      extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
      tools: ["lsp", "bash", "codemode"],
      timeoutMs: 150_000,
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: callId,
              name: "codemode",
              arguments: {
                code: `// @options: {"timeout_ms": 120000}
const counts = [];
let served = 0;
for (let round = 0; round < ${ROUNDS}; round++) {
  const found = await lsp("textDocument/documentSymbol", { textDocument: { uri: "note.ts" } });
  if (found.some(({ name }) => name === "label")) served++;
  const live = await tools.bash({ command: "pgrep -fc '${id}-serve[r]' || true" });
  counts.push(Number(live.output.trim()));
  await tools.bash({ command: "sleep 1" });
}
text("served=" + served + ";counts=" + counts.join(","));`,
              },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done")]),
      ],
    }).run("Search for label three times.");
    const result = getToolResultText(run, callId);
    const execution = getToolExecution(run, callId);
    expect(execution.isError, result).toBe(false);
    const match = /served=(\d+);counts=([\d,]+)/u.exec(result);
    expect(match, result).not.toBeNull();
    return {
      served: Number(match?.[1]),
      counts: (match?.[2] ?? "").split(",").map(Number),
      report: `session ${index}: ${result}`,
    };
  });
}
