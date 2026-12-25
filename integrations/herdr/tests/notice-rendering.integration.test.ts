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
      extensions: [ide.extension, path.join(root, "tests/fixtures/notice-rendering.ts")],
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
    const lines = saved.trimEnd().split("\n");
    const header = JSON.parse(lines[0]) as Record<string, unknown>;
    header.cwd = cwd;
    lines[0] = JSON.stringify(header);
    const session = path.join(cwd, "legacy-session.jsonl");
    await writeFile(session, `${lines.join("\n")}\n`);
    const resumed = await new PiIntegrationTest({
      testName: "herdr-notice-resume",
      tuiSize: { cols: 160, rows: 60 },
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [
        ide.extension,
        path.join(root, "tests/fixtures/notice-rendering.ts"),
        path.join(
          path.dirname(path.dirname(root)),
          "tests/integration/fixtures/restore-tool-history.ts",
        ),
      ],
      environment: { IDE_RESTORE_SESSION: session },
      tools: ["notice_fixture"],
      timeoutMs: 60000,
      conversation: [assistantMessage([text("Restored fixture.", once)])],
    }).run("/restore-tool-history");
    expect(resumed.tuiRenderedOutput).toContain("visible-control-marker");
    const resumedRequests = JSON.stringify(resumed.providerRequests);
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
        expect(resumedRequests).toContain(marker);
        expect(requests).toContain(marker);
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 90000);
