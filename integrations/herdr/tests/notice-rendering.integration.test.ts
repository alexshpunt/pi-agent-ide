import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  PiIntegrationTest,
  PiRun,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test/base";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";

const root = path.dirname(import.meta.dirname);
const repoRoot = path.dirname(path.dirname(root));
const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };

test("legacy and new Herdr notices stay out of the transcript but remain in context", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-notices-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-notice-rendering",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [
        ide.extension,
        path.join(root, "tests/fixtures/notice-rendering.ts"),
        path.join(repoRoot, "tests/integration/fixtures/restore-tool-history.ts"),
      ],
      environment: { IDE_HISTORY_EXPANDED: "1" },
      tools: ["notice_fixture"],
      timeoutMs: 60000,
      conversation: [
        assistantMessage(
          [toolCall({ id: "notice", name: "notice_fixture", arguments: {}, ...once })],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Finished fixture.", once)]),
      ],
    }).run("Emit the notice fixtures.");
    await ide.record(result.artifacts.directory);
    const saved = (await PiRun.open(result.artifacts.run)).session;
    if (!saved) throw new Error("Missing fixture session");
    const session = path.join(cwd, "legacy-session.jsonl");
    await writeFile(session, saved);
    const resumed = await new PiIntegrationTest({
      testName: "herdr-notice-resume",
      // A standalone TUI is required to dispatch the restore slash command.
      tuiSize: { cols: 160, rows: 60 },
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [
        ide.extension,
        path.join(root, "tests/fixtures/notice-rendering.ts"),
        path.join(repoRoot, "tests/integration/fixtures/restore-tool-history.ts"),
      ],
      environment: { IDE_HISTORY_EXPANDED: "1", IDE_RESTORE_SESSION: session },
      tools: ["notice_fixture"],
      timeoutMs: 60000,
      conversation: [assistantMessage([text("Restored fixture.", once)])],
    }).run("/restore-tool-history");
    expect(resumed.tuiRenderedOutput).toContain("visible-control-marker");
    expect(result.tuiRenderedOutput).toContain("visible-control-marker");
    const requests = JSON.stringify(result.providerRequests);
    for (const type of [
      "herdr-replica",
      "herdr-ownership",
      "herdr-agents-wait",
      "herdr-recovery",
    ]) {
      for (const prefix of ["legacy", "new"]) {
        const marker = `${prefix}-marker-${type}`;
        expect(result.tuiRenderedOutput).not.toContain(marker);
        expect(resumed.tuiRenderedOutput).not.toContain(marker);
        expect(requests).toContain(marker);
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 90000);
