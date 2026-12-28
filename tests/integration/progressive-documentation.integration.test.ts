import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  assistantMessage,
  getToolExecution,
  getToolResultMessage,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { afterAll, afterEach, expect, test } from "vitest";
import { forceStandaloneIntegrationFile } from "#integration/support/pi-runtime/standalone.ts";

const extension = process.env.PI_AGENT_IDE_TEST_EXTENSION ?? path.resolve("src/pi-agent-ide.ts");
const guides = path.resolve("tests/integration/fixtures/tool-guides.ts");
const workspaces: string[] = [];
const restoreRuntime = forceStandaloneIntegrationFile();
afterAll(restoreRuntime);

afterEach(async () => {
  await Promise.all(
    workspaces.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

test("lists guides, reads one and rejects an unknown one", async () => {
  const workspace = await createWorkspace();
  const result = await run(workspace, [
    { id: "list", name: "read", arguments: { path: "docs:" } },
    { id: "guide", name: "read", arguments: { path: "docs:fixture-search-guide" } },
    { id: "unknown", name: "read", arguments: { path: "docs:missing" } },
    { id: "retired", name: "read", arguments: { path: "docs:apply" } },
  ]);

  for (const id of ["ssh", "terminal", "fixture-search-guide"])
    expect(getToolResultText(result, "list")).toContain(`\`${id}\``);
  for (const id of ["editing", "search"])
    expect(getToolResultText(result, "list")).not.toContain(`\`${id}\``);
  expect(getToolResultText(result, "guide")).toContain("Second search line.");
  for (const id of ["unknown", "retired"])
    expect(getToolExecution(result, id).isError, id).toBe(true);
});

test("a guide never comes with the result of a tool", async () => {
  const workspace = await createWorkspace();
  const result = await run(
    workspace,
    [
      { id: "direct", name: "search", arguments: { query: "marker", path: "example.ts" } },
      {
        id: "script",
        name: "codemode",
        arguments: { code: 'return await read("example.ts");' },
      },
    ],
    ["read", "search", "codemode"],
  );
  for (const id of ["direct", "script"]) {
    expect(getToolExecution(result, id).isError, id).toBe(false);
    expect(getToolResultText(result, id)).not.toContain("search line.");
  }
});

test("filters documents with their disabled owner modules", async () => {
  const workspace = await createWorkspace();
  await mkdir(path.join(workspace, ".pi", "pi-agent-ide"), { recursive: true });
  await writeFile(
    path.join(workspace, ".pi", "pi-agent-ide", "extensions.json"),
    JSON.stringify({ disabled: ["ide.ast"] }),
  );
  const result = await run(workspace, [
    { id: "list-filtered", name: "read", arguments: { path: "docs:" } },
  ]);
  expect(getToolResultText(result, "list-filtered")).toContain("`ssh`");
  expect(getToolResultText(result, "list-filtered")).not.toContain("`ast-search`");
});

test.each(["direct", "codemode"] as const)("searches packaged guides through %s", async (mode) => {
  const workspace = await createWorkspace();
  const literalQueries = [
    { id: "docs-trailing-colon", query: "ZinLaptop:", line: 4 },
    { id: "docs-former-prefix", query: "ast:$NAME", line: 5 },
  ];
  const calls = [
    ...literalQueries.map(({ id, query }) => ({
      id,
      name: "search",
      arguments: { path: "docs:search-fixture-one", query },
    })),
    {
      id: "docs-all",
      name: "search",
      arguments: { path: "docs:all", query: "unique-doc-needle" },
    },
    { id: "docs-bare", name: "search", arguments: { path: "docs:", query: "unique-doc-needle" } },
    {
      id: "docs-regex",
      name: "search",
      arguments: { path: "docs:all", query: "regex:^unique-doc-needle", limit: 3 },
    },
    {
      id: "docs-one",
      name: "search",
      arguments: { path: "docs:search-fixture-one", query: "unique-doc-needle", limit: 1 },
    },
    {
      id: "docs-empty",
      name: "search",
      arguments: { path: "docs:search-fixture-one", query: "absent-needle" },
    },
    {
      id: "docs-missing",
      name: "search",
      arguments: { path: "docs:search-fixture-missing", query: "unique-doc-needle" },
    },
  ];
  const result = await new PiIntegrationTest({
    testName: `docs-search-${mode}`,
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd: workspace,
    rawMode: false,
    extensions: [
      extension,
      path.resolve("tests/integration/fixtures/search-documentation.ts"),
      ...(mode === "codemode" ? ["builtin:codemode"] : []),
    ],
    tools: ["read", "search", ...(mode === "codemode" ? ["codemode"] : [])],
    conversation: [
      ...calls.map((call) =>
        assistantMessage(
          [
            toolCall(
              mode === "direct"
                ? call
                : {
                    id: call.id,
                    name: "codemode",
                    arguments: {
                      // A failed Search resolves to null; its reason ends the Codemode result.
                      // Guide matches select no text, so neither they nor the list have ids.
                      code: `const value = await tools.search(${JSON.stringify(call.arguments)}); text(value === null ? "search failed" : value.matches.map((match) => match.path + ":" + match.line + ":" + ("id" in match ? "id" : "") + ":" + match.text).join("\\n") + "\\n" + JSON.stringify({ complete: value.complete, id: "id" in value }));`,
                    },
                  },
            ),
          ],
          { stopReason: "toolUse" },
        ),
      ),
      assistantMessage([text("Done")]),
    ],
  }).run("Search packaged guide bodies");
  const resultText = (id: string) =>
    getToolResultMessage(result, id)
      .content.filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
  for (const { id, query, line } of literalQueries) {
    if (mode === "direct") {
      expect(getToolResultMessage(result, id).details).toMatchObject({
        payload: {
          complete: true,
          matches: [{ source: "docs:search-fixture-one", lineNumber: line, matchedText: query }],
        },
      });
    } else {
      expect(resultText(id)).toContain(`docs:search-fixture-one:${line}::${query}`);
    }
  }
  expect(resultText("docs-all")).toContain("docs:search-fixture-one:2:");
  expect(resultText("docs-all")).toContain("docs:search-fixture-two:2:");
  expect(resultText("docs-regex")).toContain("docs:search-fixture-one:2:");
  expect(resultText("docs-regex")).toContain("docs:search-fixture-two:2:");
  expect(resultText("docs-one")).not.toContain("docs:search-fixture-two");
  if (mode === "direct") {
    expect(getToolResultMessage(result, "docs-one").details).toMatchObject({
      payload: { complete: false, reason: "limit", matches: [expect.any(Object)] },
    });
    expect(getToolResultMessage(result, "docs-empty").details).toMatchObject({
      payload: { complete: true, matches: [] },
    });
  } else {
    expect(resultText("docs-one")).toContain('{"complete":false,"id":false}');
    expect(resultText("docs-empty")).toContain('{"complete":true,"id":false}');
    expect(resultText("docs-empty")).not.toMatch(/^docs:/mu);
    for (const id of ["docs-all", "docs-regex"]) {
      expect(resultText(id)).toContain('{"complete":true,"id":false}');
      expect(resultText(id)).not.toMatch(/:id:/mu);
    }
  }
  if (mode === "codemode")
    for (const id of ["docs-missing", "docs-bare"]) {
      expect(resultText(id)).toContain("search failed");
    }
  expect(resultText("docs-all")).not.toContain("SEARCH#");
  if (mode === "direct") {
    const details = getToolResultMessage(result, "docs-all").details as {
      payload: { complete: boolean; matches: { source: string; lineNumber: number }[] };
    };
    expect(details.payload.complete).toBe(true);
    expect(details.payload.matches.map((match) => [match.source, match.lineNumber])).toEqual([
      ["docs:search-fixture-one", 2],
      ["docs:search-fixture-one", 3],
      ["docs:search-fixture-two", 2],
    ]);
    expect(getToolExecution(result, "docs-missing").isError).toBe(true);
    expect(getToolExecution(result, "docs-bare").isError).toBe(true);
  }
});
async function createWorkspace(): Promise<string> {
  const workspace = await mkdtemp(path.join(tmpdir(), "progressive-docs-"));
  workspaces.push(workspace);
  await writeFile(path.join(workspace, "example.ts"), "export const marker = 1;\n");
  return workspace;
}

async function run(
  cwd: string,
  calls: readonly {
    readonly id: string;
    readonly name: string;
    readonly arguments: Readonly<Record<string, unknown>>;
  }[],
  tools: readonly string[] = ["read"],
) {
  return new PiIntegrationTest({
    testName: calls[0]?.id ?? "progressive-docs",
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    extensions: [extension, guides, ...(tools.includes("codemode") ? ["builtin:codemode"] : [])],
    tools,
    conversation: [
      ...calls.map((call) => assistantMessage([toolCall(call)], { stopReason: "toolUse" })),
      assistantMessage([text("Done")]),
    ],
  }).run("Exercise progressive documentation");
}
