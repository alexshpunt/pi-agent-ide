/// <reference types="node" />
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { run } from "#axi/cli.ts";
import { LinearMcpClient } from "#axi/mcp.ts";
import type { Runtime } from "#axi/types.ts";

type Input = Record<string, unknown>;

/** A Linear MCP server that lists only new tool names but still answers some old ones. */
async function server(t: TestContext, listed: Array<{ name: string; inputSchema: Input }> = []) {
  const calls: Array<[string, Input]> = [];
  const answers: Partial<Record<string, (input: Input) => unknown>> = {
    get_workspace: () => ({ url: "https://linear.app/example" }),
    get_issue: (input) => ({ id: input.id, title: "Fixture", estimate: null }),
    list_issues: (input) => ({ issues: [{ id: "ENG-1", title: input.query }] }),
    save_issue: (input) => ({ id: "ENG-2", title: input.title }),
  };
  const remote = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
  remote.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...["CreateIssue", "ListIssues", "RetrieveEntities"].map((name) => ({
        name,
        inputSchema: { type: "object" as const },
      })),
      ...listed.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema, type: "object" } })),
    ],
  }));
  remote.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const input = params.arguments ?? {};
    calls.push([params.name, input]);
    const answer = answers[params.name];
    if (!answer) throw new McpError(ErrorCode.InvalidParams, `Tool ${params.name} not found`);
    return { content: [{ type: "text", text: JSON.stringify(answer(input)) }] };
  });
  const sdk = new Client({ name: "linear-test", version: "1" });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  await remote.connect(peer);
  await sdk.connect(transport);
  const directory = await mkdtemp(path.join(tmpdir(), "linear-unlisted-"));
  t.after(async () => {
    await sdk.close();
    await remote.close();
    await rm(directory, { recursive: true, force: true });
  });
  const client = new LinearMcpClient({ url: "https://example.test/mcp", token: "fixture" });
  client.client = sdk;
  const runtime: Runtime = {
    cwd: directory,
    env: {},
    stdout: process.stdout,
    mcpUrl: "https://example.test/mcp",
    client,
  };
  const invoke = async (operation: string, input: Input) => {
    const file = path.join(directory, "input.json");
    await writeFile(file, JSON.stringify(input), { mode: 0o600 });
    return run(
      ["resources", "invoke", operation, "--workspace", "example", "--input-file", file],
      runtime,
    );
  };
  const sent = () => calls.filter(([name]) => name !== "get_workspace");
  return { runtime, invoke, sent };
}

void test("unlisted operations stay readable, searchable and writable with input validation", async (t) => {
  const { runtime, invoke, sent } = await server(t);
  const capabilities = await run(["resources", "capabilities", "--workspace", "example"], runtime);
  assert.match(capabilities, /get_issue,/);
  assert.match(capabilities, /save_issue,/);
  assert.doesNotMatch(capabilities, /CreateIssue/);

  for (const [operation, input] of [
    ["get_issue", { id: "ENG-1" }],
    ["list_issues", { query: "fixture", limit: 5 }],
    ["save_issue", { title: "New", team: "ENG" }],
  ] as const) {
    assert.match(await invoke(operation, input), /effect: applied/);
    assert.deepEqual(sent().at(-1), [operation, input]);
  }
  await assert.rejects(invoke("save_issue", { invented: true }), /LINEAR_INPUT_INVALID/);
  assert.equal(sent().length, 3);
});

void test("a listed operation keeps its live schema", async (t) => {
  const { invoke } = await server(t, [
    { name: "get_issue", inputSchema: { properties: { id: {}, added: { type: "boolean" } } } },
  ]);
  assert.match(await invoke("get_issue", { id: "ENG-1", added: true }), /effect: applied/);
});

void test("an operation Linear dropped is reported by name as not applied and sent once", async (t) => {
  const { invoke, sent } = await server(t);
  const output = await invoke("save_comment", { issueId: "ENG-1", body: "text" });
  assert.match(output, /effect: not-applied/);
  assert.match(output, /LINEAR_SAVE_COMMENT_NO_LONGER_OFFERED/);
  assert.equal(sent().length, 1);
});
