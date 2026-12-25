// Releases, customers, notifications, custom views, agent skills and triage over the public API.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LinearApiClient } from "#axi/api/client.ts";
import { LinearApiTransport } from "#axi/api/transport.ts";
import { ResourceOperationFailure } from "#axi/lib/resource-failure.ts";
import type { InputRecord, McpResult } from "#axi/types.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const connection = (nodes: unknown[], endCursor?: string) => ({
  nodes,
  pageInfo: { hasNextPage: Boolean(endCursor), endCursor: endCursor ?? null },
});

interface Request {
  query: string;
  variables: Record<string, unknown>;
}

/** Without `old`, every old operation is gone. */
function connect(
  answer: (request: Request) => Record<string, unknown>,
  old?: (name: string) => McpResult | undefined,
) {
  const requests: Request[] = [];
  const oldCalls: string[] = [];
  const api = new LinearApiTransport({
    tokenProvider: { getToken: async () => "token", clearCache: async () => {} },
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(init?.body as string) as Request;
      requests.push(request);
      return Response.json({ data: answer(request) });
    },
  });
  const client = new LinearApiClient({
    api,
    usesApi: async () => true,
    mcp: {
      listTools: async () => [],
      callTool: async (name) => {
        oldCalls.push(name);
        const result = old?.(name);
        if (!result) throw new ResourceOperationFailure("OPERATION", "NOT_OFFERED");
        return result;
      },
    },
  });
  const call = async (name: string, input: InputRecord) => {
    const result = await client.callTool(name, input);
    const text = result.content?.[0]?.text ?? "";
    return { isError: result.isError ?? false, json: JSON.parse(text) as unknown };
  };
  return { call, requests, oldCalls };
}

const oldReply = (value: unknown): McpResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});

const team = { id: ID, key: "ABC", name: "Main" };

void test("triage without a schedule is read from the API in the old shape", async () => {
  const { call, oldCalls } = connect(() => ({
    teams: connection([{ ...team, triageEnabled: true, triageResponsibility: null }]),
  }));
  const reply = await call("get_triage_responsibility", { team: "ABC" });
  assert.deepEqual(reply.json, { team, triageEnabled: true, currentUser: null });
  assert.deepEqual(oldCalls, []);
});

void test("triage with a schedule or for one user stays with the old operation", async () => {
  const answer = { schedule: true };
  const { call, oldCalls, requests } = connect(
    () => ({
      teams: connection([{ ...team, triageEnabled: true, triageResponsibility: { id: ID } }]),
    }),
    () => oldReply(answer),
  );
  assert.deepEqual((await call("get_triage_responsibility", { team: "ABC" })).json, answer);
  await call("get_triage_responsibility", { team: "ABC", user: "me" });
  assert.equal(oldCalls.length, 2);
  assert.equal(requests.length, 1);
});

void test("directories without a known object use the old operation while it answers", async () => {
  const { call, requests } = connect(
    () => ({}),
    () => oldReply({ releases: [], hasNextPage: false }),
  );
  await call("list_releases", {});
  await call("save_release", { name: "1.0", pipeline: "Main" });
  assert.equal(requests.length, 0);
});

void test("a refused old read is not repeated through the API", async () => {
  const forbidden = { isError: true, content: [{ type: "text", text: '{"status":403}' }] };
  const { call, requests } = connect(
    () => ({}),
    () => forbidden,
  );
  assert.equal((await call("list_customers", {})).isError, true);
  assert.equal(requests.length, 0);
});

void test("custom views keep the old list shape and report further pages", async () => {
  const { call, requests } = connect(() => ({
    customViews: connection([{ id: ID, name: "Bugs", modelName: "Issue", shared: true }], "next"),
  }));
  const reply = await call("list_custom_views", { query: "bug", team: ID, limit: 1 });
  assert.deepEqual(reply.json, {
    customViews: [{ id: ID, name: "Bugs", shared: true, type: "Issue" }],
    hasNextPage: true,
    cursor: "next",
  });
  assert.deepEqual(requests[0]?.variables.filter, {
    and: [{ name: { containsIgnoreCase: "bug" } }, { team: { id: { eq: ID } } }],
  });
});

void test("a release is created with a pipeline and stage found by name", async () => {
  const { call, requests } = connect(({ query, variables }) => {
    if (query.includes("releasePipelines("))
      return { releasePipelines: connection([{ id: "p1", name: "App", slugId: "app" }]) };
    if (query.includes("releasePipeline("))
      return {
        releasePipeline: { stages: connection([{ id: "s1", name: "Shipped", type: "completed" }]) },
      };
    const input = variables.input as Record<string, unknown>;
    return { releaseCreate: { success: true, release: { id: input.id, name: input.name } } };
  });
  const reply = await call("save_release", { name: "1.0", pipeline: "app", stage: "completed" });
  const sent = requests.at(-1)?.variables.input as Record<string, unknown>;
  assert.equal(sent.pipelineId, "p1");
  assert.equal(sent.stageId, "s1");
  assert.deepEqual(reply.json, { id: sent.id, name: "1.0" });
});

void test("an unknown pipeline lists nothing and says so", async () => {
  const { call, requests } = connect(() => ({ releasePipelines: connection([]) }));
  const reply = await call("list_releases", { pipeline: "Gone" });
  assert.equal(reply.isError, true);
  assert.equal(requests.length, 1);
});

void test("pipelines with stages are read in smaller pages and mark a cut list", async () => {
  const stage = { id: "s1", name: "Planned" };
  const { call, requests } = connect(() => ({
    releasePipelines: connection([
      { id: ID, stages: { nodes: [stage], pageInfo: { hasNextPage: true } } },
    ]),
  }));
  const reply = await call("list_release_pipelines", { includeStages: true, limit: 200 });
  assert.deepEqual(reply.json, {
    releasePipelines: [{ id: ID, stages: [stage], stagesTruncated: true }],
    hasNextPage: false,
  });
  assert.equal(requests[0]?.variables.first, 50);
});

void test("release note content is returned as text", async () => {
  const { call } = connect(() => ({
    releaseNote: { id: ID, title: "Notes", documentContent: { content: "Fixed." } },
  }));
  assert.deepEqual((await call("get_release_note", { id: ID })).json, {
    id: ID,
    title: "Notes",
    content: "Fixed.",
  });
});

void test("customer needs take a project identifier where an issue is expected", async () => {
  const { call, requests } = connect(() => ({ customerNeeds: connection([]) }));
  await call("list_customer_needs", { issue: "P-ABC-2" });
  assert.deepEqual(requests[0]?.variables.filter, {
    and: [{ project: { id: { eq: "P-ABC-2" } } }],
  });
});

void test("a customer need is saved with the ids of its customer and issue", async () => {
  const { call, requests } = connect(({ query }) =>
    query.includes("LinearReferences")
      ? { r0: connection([{ id: "c1" }]), r1: connection([{ id: "i1" }]) }
      : { customerNeedCreate: { success: true, need: { id: ID } } },
  );
  await call("save_customer_need", { body: "Wanted", customer: "Acme", issue: "ABC-1" });
  assert.deepEqual(requests[1]?.variables.input, {
    body: "Wanted",
    customerId: "c1",
    issueId: "i1",
  });
});

void test("a customer need attached to a project is left to the old operation", async () => {
  const { call, requests } = connect(() => ({}));
  await assert.rejects(call("save_customer_need", { body: "Wanted", project: "Site" }));
  assert.equal(requests.length, 0);
});

void test("without the old operation notifications name their subject", async () => {
  const { call } = connect(() => ({
    inboxNotifications: connection([
      {
        id: ID,
        type: "issueAssignedToYou",
        category: "assignments",
        issue: { title: "Fix it", url: "https://linear.app/example/issue/ABC-1" },
      },
    ]),
  }));
  const reply = (await call("get_notifications", {})).json as {
    notifications: Array<Record<string, unknown>>;
  };
  assert.equal(reply.notifications[0]?.title, "Fix it");
  assert.equal(reply.notifications[0]?.url, "https://linear.app/example/issue/ABC-1");
});

void test("marking a notification unread clears its read time", async () => {
  const { call, requests } = connect(() => ({
    notificationUpdate: { success: true, notification: { id: ID, readAt: null } },
  }));
  await call("mark_notification", { id: ID, read: false });
  assert.deepEqual(requests[0]?.variables, { id: ID, input: { readAt: null } });
});
