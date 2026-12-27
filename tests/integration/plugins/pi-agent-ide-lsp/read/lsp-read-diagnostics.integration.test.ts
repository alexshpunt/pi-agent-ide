import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { restoreReadDetails } from "#src/extensions/pi-agent-read/src/core/tools/read/persisted-result.ts";
import type { ReadResultDetails } from "pi-agent-read/api/tools/read";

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

const generatedExtensions = await generateReadExtensions([
  "src/core/extension.ts",
  "src/extensions/pi-agent-read/extensions/pi-agent-filesystem/plugins/pi-agent-filesystem-text/index.ts",
  "src/extensions/pi-agent-read/extensions/pi-agent-filesystem/index.ts",
  "src/extensions/pi-agent-text-editor/plugins/pi-agent-text-anchor-line-hash/index.ts",
  "src/extensions/pi-agent-search/index.ts",
  "src/extensions/pi-agent-search/plugins/pi-agent-search-text/index.ts",
  "src/plugins/pi-agent-ide-lsp/index.ts",

  "src/plugins/pi-agent-ide-lint/index.ts",
  "src/plugins/pi-agent-ide-diagnostics/index.ts",
]);
const tempRoot = path.resolve(".tmp/pi-agent-lsp");

afterAll(async () => {
  await generatedExtensions.dispose();
  await rm(tempRoot, { recursive: true, force: true });
});

test("read shows LSP diagnostics without changing the source", async () => {
  await withTempDirectory(async (directory) => {
    const fileName = "lsp-diagnostics.ts";
    const file = path.join(directory, fileName);
    const source = [
      "export function getValue(): number {",
      '    const value: number = "wrong";',
      "    return value;",
      "}",
      "",
    ].join("\n");
    await writeTypeScriptProject(directory, fileName, source);

    const result = await new PiIntegrationTest({
      artifactsDir: testArtifactsDir(expect.getState().testPath),
      testName: "read-lsp-diagnostics",
      cwd: directory,
      extensions: generatedExtensions.paths,
      tools: ["read"],
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "read-lsp-diagnostics",
              name: "read",
              arguments: { path: fileName, offset: 2, limit: 1, views: ["diagnostics"] },
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("The LSP diagnostic read finished")]),
      ],
    }).run("Read the invalid TypeScript line and inspect its LSP diagnostics");

    expect(await readFile(file, "utf8")).toBe(source);

    const rendered = getToolResultText(result, "read-lsp-diagnostics");
    expect(rendered).toContain('const value: number = "wrong"');
    expect(rendered).toContain("<!-- tsc:");
    expect(rendered).toContain("[ERROR] tsc:2322:");
    expect(rendered).not.toContain("export function getValue");

    const message = getToolResultMessage(result, "read-lsp-diagnostics");
    const details = restoreReadDetails(message.details as ReadResultDetails, rendered) as {
      readonly startLine?: number;
      readonly endLine?: number;
      readonly totalLines?: number;
      readonly lines?: readonly { readonly lineNumber: number }[];
    };

    expect(details).toMatchObject({ startLine: 2, endLine: 2, totalLines: 4 });
    expect(details.lines?.map((line) => line.lineNumber)).toEqual([2]);
    expect(details.lines?.[0]).not.toHaveProperty("hints");
  });
}, 60_000);

async function writeTypeScriptProject(
  directory: string,
  fileName: string,
  source: string,
): Promise<void> {
  const configDirectory = path.join(directory, ".pi", "pi-agent-ide");
  await mkdir(configDirectory, { recursive: true });
  await writeFile(
    path.join(configDirectory, "lsp-servers.json"),
    JSON.stringify({
      version: 1,
      servers: {
        "typescript-language-server": {
          command: [path.join(process.cwd(), "node_modules/.bin/tsc"), "--lsp", "--stdio"],
          rootMarkers: ["tsconfig.json"],
          languages: { typescript: { extensions: [".ts"] } },
          capabilities: ["diagnostics"],
        },
      },
    }),
    "utf8",
  );
  await writeFile(
    path.join(directory, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { noEmit: true, strict: true }, include: [fileName] }),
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
