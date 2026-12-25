import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  brokerDelivery,
  listDifferences,
  listWatch,
  McpListWatch,
  readWatchState,
  type ProjectNotice,
} from "#axi/api/watch.ts";
import type { LinearApi } from "#axi/api/transport.ts";
import { LinearMcpClient } from "#axi/mcp.ts";

const PROJECT = "11111111-2222-4333-8444-555555555555";

const tool = (name: string, inputs: string[], required: string[] = []): Tool => ({
  name,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(inputs.map((input) => [input, {}])),
    required,
  },
});
const FULL = [
  tool("UpdateIssue", ["issue", "description"], ["issue"]),
  tool("RetrieveEntities", ["entities", "selectByType"], ["entities"]),
];

async function directory(t: TestContext): Promise<string> {
  const created = await mkdtemp(path.join(tmpdir(), "linear-watch-"));
  t.after(() => rm(created, { recursive: true, force: true }));
  return created;
}

async function watch(t: TestContext, refusal?: string) {
  const statePath = path.join(await directory(t), "watch.json");
  const sent: ProjectNotice[] = [];
  const answer = { refusal, project: PROJECT as string | undefined, lookups: 0 };
  const open = () =>
    new McpListWatch({
      statePath,
      project: async () => async () => {
        answer.lookups++;
        return answer.project;
      },
      deliver: async (notice) => {
        sent.push(notice);
        return answer.refusal;
      },
    });
  return { subject: open(), open, sent, answer, state: () => readWatchState(statePath) };
}

void test("only what is still needed from the list counts as a difference", () => {
  assert.deepEqual(listDifferences([...FULL, tool("Unrelated", [])]), []);
  const differences = listDifferences([tool("UpdateIssue", ["issue", "team"], ["issue", "team"])]);
  assert.equal(differences.length, 3);
  assert.match(differences[0] ?? "", /UpdateIssue.*description/);
  assert.match(differences[1] ?? "", /UpdateIssue.*requires.*team/);
  assert.match(differences[2] ?? "", /RetrieveEntities/);
});

void test("a difference is delivered once, also across later loads", async (t) => {
  const { subject, sent, answer, state } = await watch(t);
  await subject.listed(FULL);
  assert.equal(sent.length, 0);
  await subject.listed(FULL.slice(1));
  await subject.listed(FULL.slice(1));
  assert.equal(sent.length, 1);
  assert.equal(answer.lookups, 1);
  assert.equal(sent[0]?.project, PROJECT);
  assert.match(sent[0]?.id ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.match(sent[0]?.message ?? "", /UpdateIssue/);
  assert.deepEqual((await state()).pending, []);
});

void test("a difference delivered to one project is not repeated to another", async (t) => {
  const { subject, open, sent, answer } = await watch(t);
  await subject.listed(FULL.slice(1));
  answer.project = "99999999-2222-4333-8444-555555555555";
  await open().listed(FULL.slice(1));
  assert.equal(sent.length, 1);
});

void test("an undelivered difference stays pending and is tried again", async (t) => {
  const { subject, sent, answer, state } = await watch(t, "no CI broker is reachable");
  answer.project = undefined;
  await subject.listed(FULL.slice(1));
  assert.equal(sent.length, 0);
  assert.equal((await state()).pending.length, 1);

  answer.project = PROJECT;
  await subject.listed(FULL.slice(1));
  assert.equal((await state()).pending[0]?.reason, "no CI broker is reachable");

  answer.refusal = undefined;
  await subject.listed(FULL.slice(1));
  assert.equal(sent.length, 2);
  assert.equal(sent[0]?.id, sent[1]?.id);
  assert.deepEqual((await state()).pending, []);
});

void test("a refused call stays pending although the list cannot show it", async (t) => {
  const { subject, answer, sent, state } = await watch(t, "no CI broker is reachable");
  await subject.listed(FULL.slice(1));
  await subject.refused("get_diff");
  assert.equal((await state()).pending.length, 2);

  // The listed operation is back; the old one was never listed.
  await subject.listed(FULL);
  const pending = (await state()).pending;
  assert.equal(pending.length, 1);
  assert.match(pending[0]?.difference ?? "", /get_diff/);

  answer.refusal = undefined;
  await subject.listed(FULL);
  assert.match(sent.at(-1)?.message ?? "", /get_diff/);
  assert.deepEqual((await state()).pending, []);
});

void test("the client reports each freshly loaded list and each tool Linear no longer has", async (t) => {
  const { subject, sent } = await watch(t);
  const remote = new Server({ name: "fixture", version: "1" }, { capabilities: { tools: {} } });
  remote.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: FULL.slice(1) }));
  remote.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    throw new McpError(ErrorCode.InvalidParams, `Tool ${params.name} not found`);
  });
  const sdk = new Client({ name: "linear-test", version: "1" });
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  await remote.connect(peer);
  await sdk.connect(transport);
  t.after(async () => {
    await sdk.close();
    await remote.close();
  });
  const client = new LinearMcpClient({
    url: "https://example.test/mcp",
    token: "fixture",
    watch: subject,
  });
  client.client = sdk;

  await client.listTools();
  await assert.rejects(client.callTool("get_diff", {}));
  assert.equal(sent.length, 2);
  assert.match(sent[0]?.message ?? "", /UpdateIssue/);
  assert.match(sent[1]?.message ?? "", /get_diff/);
});

/** A broker that answers each notice with the given frame type. */
async function broker(t: TestContext, socketPath: string, type: string) {
  const received: Array<Record<string, unknown>> = [];
  const server: NetServer = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      const notice = JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as Record<string, unknown>;
      received.push(notice);
      socket.write(`${JSON.stringify({ type, id: notice.id, reason: "message is blank" })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return received;
}

void test("the broker delivery tells an accepted notice from one that was not", async (t) => {
  const root = await directory(t);
  const notice = { id: PROJECT, project: PROJECT, message: "Fixture notice" };
  const accepting = path.join(root, "a.sock");
  const refusing = path.join(root, "r.sock");
  const received = await broker(t, accepting, "project-notice-ack");
  await broker(t, refusing, "project-notice-refused");

  const deliver = (socket: string) => brokerDelivery({ PI_GITHUB_BROKER_SOCKET: socket })(notice);
  assert.equal(await deliver(accepting), undefined);
  assert.deepEqual(received, [{ type: "project-notice", ...notice }]);
  assert.match((await deliver(refusing)) ?? "", /message is blank/);
  assert.equal(typeof (await deliver(path.join(root, "missing.sock"))), "string");
});

void test("a normal run notifies the project bound to the repository", async (t) => {
  const root = await directory(t);
  const repo = path.join(root, "repo");
  const agent = path.join(root, "agent");
  await mkdir(path.join(repo, ".git"), { recursive: true });
  await writeFile(path.join(repo, ".linear-project"), JSON.stringify({ project: "Fixture" }));
  const socket = path.join(root, "b.sock");
  const received = await broker(t, socket, "project-notice-ack");
  const api: LinearApi = {
    read: async () => ({ projects: { nodes: [{ id: PROJECT }] } }),
    write: async () => assert.fail("the watch writes nothing to Linear"),
  };

  await listWatch({
    api,
    cwd: repo,
    env: { PI_CODING_AGENT_DIR: agent, PI_GITHUB_BROKER_SOCKET: socket },
  }).listed([]);

  assert.equal(received.length, 2);
  assert.ok(received.every((notice) => notice.project === PROJECT));
  const state = JSON.parse(await readFile(path.join(agent, "linear-mcp-watch.json"), "utf8")) as {
    delivered: string[];
  };
  assert.equal(state.delivered.length, 2);
});
