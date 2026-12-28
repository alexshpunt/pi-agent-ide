import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { restoreReadDetails } from "#src/extensions/pi-agent-read/src/core/tools/read/persisted-result.ts";
import type { ReadResultDetails } from "pi-agent-read/api/read-plugin";

import {
  assistantMessage,
  getToolResultMessage,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { afterAll, expect, test } from "vitest";

import { generateReadExtensions } from "pi-agent-read/testing";

import { eslintRuntimeEnvironment } from "#integration-tests/support/eslint-runtime/environment.ts";

const generatedExtensions = await generateReadExtensions([
  "src/core/extension.ts",
  "src/extensions/pi-agent-read/extensions/pi-agent-filesystem/plugins/pi-agent-filesystem-text/index.ts",
  "src/extensions/pi-agent-read/extensions/pi-agent-filesystem/index.ts",
  "src/extensions/pi-agent-text-editor/plugins/pi-agent-text-anchor-line-hash/index.ts",
  "src/plugins/pi-agent-ide-lint/index.ts",

  "src/plugins/pi-agent-ide-lsp/index.ts",
  "src/plugins/pi-agent-ide-diagnostics/index.ts",
]);
const tempRoot = path.resolve(".tmp/pi-agent-lint");

afterAll(async () => {
  await generatedExtensions.dispose();
  await rm(tempRoot, { recursive: true, force: true });
});

test("read shows lint diagnostics without changing the source", async () => {
  await withTempDirectory(async (directory) => {
    const fileName = "lint-diagnostics.js";
    const file = path.join(directory, fileName);
    const source = ["export function logValue() {", '    console.log("debug");', "}", ""].join(
      "\n",
    );
    await writeJavaScriptProject(directory, fileName, source);

    const result = await new PiIntegrationTest({
      artifactsDir: testArtifactsDir(expect.getState().testPath),
      testName: "read-lint-diagnostics",
      environment: eslintRuntimeEnvironment(),
      cwd: directory,
      extensions: generatedExtensions.paths,
      tools: ["read"],
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "read-lint-diagnostics",
              name: "read",
              arguments: { path: fileName, offset: 2, limit: 1, views: ["diagnostics"] },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("The lint diagnostic read finished")]),
      ],
    }).run("Read the invalid JavaScript line and inspect its lint diagnostics");

    expect(await readFile(file, "utf8")).toBe(source);

    const rendered = getToolResultText(result, "read-lint-diagnostics");
    expect(rendered).toContain('console.log("debug")');
    expect(rendered).toContain("[ERROR] eslint_d:no-console:");
    expect(rendered).toContain("<!-- eslint_d:");
    expect(rendered).not.toContain("export function logValue");

    const message = getToolResultMessage(result, "read-lint-diagnostics");
    const details = restoreReadDetails(message.details as ReadResultDetails, rendered) as {
      readonly startLine?: number;
      readonly endLine?: number;
      readonly totalLines?: number;
      readonly lines?: readonly { readonly lineNumber: number }[];
    };

    expect(details).toMatchObject({ startLine: 2, endLine: 2, totalLines: 3 });
    expect(details.lines?.map((line) => line.lineNumber)).toEqual([2]);
    expect(details.lines?.[0]).not.toHaveProperty("hints");
  });
}, 60_000);

test("external diagnostics use the external project's linter", async () => {
  await withTempDirectory(async (currentProject) => {
    const externalProject = await mkdtemp(path.join(tempRoot, "external-"));
    try {
      const fileName = "external-lint.js";
      const file = path.join(externalProject, fileName);
      const source = 'console.log("external");\n';
      await writeJavaScriptProject(externalProject, fileName, source);

      const result = await new PiIntegrationTest({
        artifactsDir: testArtifactsDir(expect.getState().testPath),
        testName: "external-project-lint-diagnostics",
        environment: eslintRuntimeEnvironment(),
        cwd: currentProject,
        extensions: generatedExtensions.paths,
        tools: ["read"],
        conversation: [
          assistantMessage(
            [
              toolCall({
                id: "external-lint",
                name: "read",
                arguments: { path: file, views: ["diagnostics"] },
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("The external lint diagnostic read finished")]),
        ],
      }).run("Read the external file with diagnostics");

      expect(await readFile(file, "utf8")).toBe(source);
      const rendered = getToolResultText(result, "external-lint");
      expect(rendered).toContain("[ERROR] eslint_d:no-console:");
    } finally {
      await rm(externalProject, { recursive: true, force: true });
    }
  });
}, 60_000);
async function writeJavaScriptProject(
  directory: string,
  fileName: string,
  source: string,
): Promise<void> {
  const configDirectory = path.join(directory, ".pi", "pi-agent-ide");
  await mkdir(configDirectory, { recursive: true });
  await writeFile(
    path.join(configDirectory, "linters.json"),
    JSON.stringify({
      version: 1,
      linters: {
        eslint: {
          extensions: [".js"],
          check: {
            command: [
              "eslint_d",
              "--format",
              "json",
              "--cache",
              "--cache-strategy",
              "content",
              "--cache-location",
              ".cache/eslintcache",
              "{file}",
            ],
          },
          diagnostics: { format: "eslint-json" },
        },
      },
    }),
    "utf8",
  );
  await writeFile(
    path.join(directory, "eslint.config.mjs"),
    ['export default [{ files: ["**/*.js"], rules: { "no-console": "error" } }];', ""].join("\n"),
    "utf8",
  );
  await writeFile(path.join(directory, fileName), source, "utf8");
}

async function withTempDirectory(callback: (directory: string) => Promise<void>): Promise<void> {
  await mkdir(tempRoot, { recursive: true });
  const directory = await mkdtemp(path.join(tempRoot, "project-"));

  try {
    await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
