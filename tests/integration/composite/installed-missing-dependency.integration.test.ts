import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, test } from "vitest";
import {
  assistantMessage,
  getToolExecution,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { forceStandaloneIntegrationFile } from "#integration/support/pi-runtime/standalone.ts";

const restoreSharedRunner = forceStandaloneIntegrationFile();

test("a broken installed dependency disables the affected module without stopping Pi", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ide-installed-"));
  try {
    execFileSync("pnpm", ["check:package"], { cwd: process.cwd(), stdio: "pipe" });
    const manifest = JSON.parse(await readFile("package.json", "utf8")) as { version: string };
    const tarball = path.resolve(
      ".agents/tmp/public-package",
      `pi-agent-ide-${manifest.version}.tgz`,
    );
    await writeFile(path.join(root, "package.json"), JSON.stringify({ private: true }));
    execFileSync("pnpm", ["add", "--prefer-offline", "--ignore-scripts", tarball], {
      cwd: root,
      stdio: "inherit",
    });

    const extension = path.join(root, "node_modules", "pi-agent-ide", "dist", "pi-agent-ide.js");
    const resolveFromPackage = createRequire(await realpath(extension));
    const spawn = resolveFromPackage.resolve("cross-spawn");
    const which = createRequire(spawn).resolve("which");
    const isexe = createRequire(which).resolve("isexe");
    const isexeDirectory = await realpath(path.dirname(isexe));
    expect(isexeDirectory.startsWith(`${await realpath(root)}${path.sep}`)).toBe(true);
    await rm(isexeDirectory, { recursive: true });

    const result = await new PiIntegrationTest({
      testName: "installed-missing-dependency",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd: root,
      extensions: [extension],
      environment: { NODE_OPTIONS: "--no-global-search-paths" },
      tools: ["bash"],
      rawMode: false,
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "still-working",
              name: "bash",
              arguments: { command: "printf fixture-ok" },
              chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([
          text("Done", { chunks: { kind: "fixed", size: Number.MAX_SAFE_INTEGER } }),
        ]),
      ],
    }).run("Check that Pi still works.");

    expect(result.exitCode).toBe(0);
    expect(getToolExecution(result, "still-working").isError).toBe(false);
    expect(result.terminalOutput).toContain("isexe");
  } finally {
    restoreSharedRunner();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
