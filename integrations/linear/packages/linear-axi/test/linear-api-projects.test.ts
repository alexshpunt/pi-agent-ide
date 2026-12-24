import assert from "node:assert/strict";
import { test } from "node:test";
import { LinearApiClient } from "#axi/api/client.ts";
import { LinearApiTransport } from "#axi/api/transport.ts";
import { ResourceOperationFailure } from "#axi/lib/resource-failure.ts";
import type { InputRecord, McpResult } from "#axi/types.ts";

interface Request {
  name: string;
  query: string;
  variables: Record<string, unknown>;
}

function connect(
  answer: (request: Request) => Record<string, unknown> | Response,
  mcp?: (name: string, input: InputRecord) => McpResult,
) {
  const requests: Request[] = [];
  const oldCalls: string[] = [];
  const api = new LinearApiTransport({
    tokenProvider: { getToken: async () => "token", clearCache: async () => {} },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init?.body as string) as Omit<Request, "name">;
      const request = { name: /^\w+ (\w+)/u.exec(body.query)?.[1] ?? "", ...body };
      requests.push(request);
      const answered = answer(request);
      return answered instanceof Response ? answered : Response.json({ data: answered });
    },
  });
  const client = new LinearApiClient({
    api,
    usesApi: async () => true,
    mcp: {
      listTools: async () => [],
      callTool: async (name, input) => {
        oldCalls.push(name);
        if (!mcp) throw new ResourceOperationFailure("OPERATION", "NOT_OFFERED");
        return mcp(name, input);
      },
    },
  });
  const call = async (name: string, input: InputRecord) => {
    const result = await client.callTool(name, input);
    const text = result.content?.[0]?.text ?? "";
    return {
      isError: result.isError ?? false,
      json: () => JSON.parse(text) as Record<string, unknown>,
    };
  };
  return { call, requests, oldCalls };
}

const connection = (nodes: unknown[] = [], next?: string) => ({
  nodes,
  pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null },
});
const team = { id: "team-1", name: "ABC", key: "ABC" };
const storedProject = {
  id: "11111111-1111-4111-8111-111111111111",
  identifier: "P-ABC-1",
  icon: null,
  color: "#bec2c8",
  name: "Tooling",
  description: "Short",
  content: "Long text",
  url: "https://linear.app/example/project/tooling-abc123",
  trashed: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  startedAt: null,
  completedAt: null,
  canceledAt: null,
  startDate: "2026-01-01",
  startDateResolution: null,
  targetDate: null,
  targetDateResolution: null,
  priority: 1,
  priorityLabel: "Urgent",
  lead: null,
  leadTeam: team,
  status: { id: "status-1", name: "In Progress", type: "started" },
  teams: connection([team]),
  labels: connection(),
  initiatives: connection(),
};
/** The reply the old operation gave for `storedProject`. */
const oldProject = {
  id: "P-ABC-1",
  uuid: storedProject.id,
  icon: null,
  color: "#bec2c8",
  name: "Tooling",
  summary: "Short",
  description: "Long text",
  url: storedProject.url,
  createdAt: storedProject.createdAt,
  updatedAt: storedProject.updatedAt,
  startedAt: null,
  completedAt: null,
  canceledAt: null,
  startDate: "2026-01-01",
  startDateResolution: null,
  targetDate: null,
  targetDateResolution: null,
  priority: { value: 1, name: "Urgent" },
  labels: [],
  initiatives: [],
  lead: {},
  leadTeam: team,
  status: storedProject.status,
  teams: [team],
};
const milestone = (id: string, sortOrder: number, progress: number, description?: string) => ({
  id,
  name: `M ${id}`,
  description: description ?? null,
  targetDate: null,
  progress,
  sortOrder,
});

void test("get_project maps the old reply with milestones and resources, reading every page", async () => {
  const link = { id: "link-1", label: "Repository", url: "https://example.com/repo" };
  const document = { id: "doc-1", title: "Notes", url: "https://example.com/doc" };
  const api = connect((request) =>
    request.name === "LinearProjectMore"
      ? { project: { externalLinks: connection([{ ...link, id: "link-2" }]) } }
      : {
          projects: connection([
            {
              ...storedProject,
              resourceCount: 3,
              projectMilestones: connection([milestone("b", 2, 48.08), milestone("a", 1, 100)]),
              documents: connection([document]),
              externalLinks: connection([link], "after-1"),
              attachments: connection(),
            },
          ]),
        },
  );
  const reply = (
    await api.call("get_project", {
      query: "P-ABC-1",
      includeMilestones: true,
      includeResources: true,
    })
  ).json();
  const { resourceCount, resources, milestones, ...rest } = reply;
  assert.deepEqual(rest, oldProject);
  assert.equal(resourceCount, 3);
  assert.deepEqual(resources, [
    { type: "document", ...document },
    { type: "link", ...link },
    { type: "link", ...link, id: "link-2" },
  ]);
  assert.deepEqual(milestones, [
    { id: "a", name: "M a", description: null, targetDate: null, progress: "100%" },
    { id: "b", name: "M b", description: null, targetDate: null, progress: "48%" },
  ]);
  assert.deepEqual(api.requests[0]?.variables.filter, { id: { eq: "P-ABC-1" } });
  assert.deepEqual(api.oldCalls, []);
});

void test("a missing project is refused and a refused read falls back to the old operation", async () => {
  const gone = connect(() => ({ projects: connection() }));
  assert.equal((await gone.call("get_project", { query: "nope" })).isError, true);
  assert.deepEqual(gone.oldCalls, []);

  const broken = connect(
    () => Response.json({ errors: [{ message: "Cannot query field" }] }, { status: 400 }),
    () => ({ content: [{ type: "text", text: JSON.stringify(oldProject) }] }),
  );
  assert.deepEqual((await broken.call("get_project", { query: "Tooling" })).json(), oldProject);
});

void test("list_projects sends the old filters and returns only the requested fields", async () => {
  const api = connect(() => ({ projects: connection([storedProject], "next-1") }));
  const reply = (
    await api.call("list_projects", {
      state: "started",
      team: "ABC",
      limit: 500,
      fields: ["name", "lead", "priority"],
    })
  ).json();
  assert.deepEqual(reply, {
    projects: [
      { name: "Tooling", lead: null, priority: { value: 1, name: "Urgent" }, id: "P-ABC-1" },
    ],
    hasNextPage: true,
    cursor: "next-1",
  });
  assert.equal(api.requests[0]?.variables.first, 50);
  const filter = api.requests[0]?.variables.filter as { and: unknown[] } | undefined;
  assert.equal(filter?.and.length, 2);
});

void test("milestones come in their order, without unset fields", async () => {
  const api = connect(() => ({
    projects: connection([
      {
        id: storedProject.id,
        projectMilestones: connection([milestone("b", 2, 48.08, "B"), milestone("a", 1, 0)]),
      },
    ]),
  }));
  const second = { id: "b", name: "M b", description: "B", progress: 48.08, sortOrder: 2 };
  assert.deepEqual((await api.call("list_milestones", { project: "Tooling" })).json(), {
    milestones: [{ id: "a", name: "M a", progress: 0, sortOrder: 1 }, second],
  });
  assert.deepEqual(
    (await api.call("get_milestone", { project: "Tooling", query: "m B" })).json(),
    second,
  );
  assert.equal(
    (await api.call("get_milestone", { project: "Tooling", query: "zz" })).isError,
    true,
  );
});

void test("project writes and unproven reads use the old operation while it is offered", async () => {
  const api = connect(
    () => ({}),
    () => ({ content: [{ type: "text", text: "{}" }] }),
  );
  for (const [name, input] of [
    ["save_project", { id: "P-ABC-1", name: "x" }],
    ["save_milestone", { project: "Tooling", name: "x" }],
    ["list_project_labels", {}],
    ["get_status_updates", { type: "project" }],
    ["delete_status_update", { type: "project", id: "update-1" }],
  ] as const)
    await api.call(name, input);
  assert.equal(api.oldCalls.length, 5);
  assert.equal(api.requests.length, 0);
});

void test("save_project reports what was not saved when a later request fails", async () => {
  const api = connect((request) => {
    if (request.name === "LinearProjectCurrent")
      return {
        projects: connection([{ id: storedProject.id, content: "old", teams: connection([team]) }]),
      };
    if (request.query.includes("entityExternalLinkCreate"))
      return Response.json({ errors: [{ message: "refused" }] }, { status: 400 });
    if (request.name === "LinearChange")
      return { projectUpdate: { success: true, project: storedProject } };
    return { project: { ...storedProject, resourceCount: 0 } };
  });
  const reply = (
    await api.call("save_project", {
      id: "P-ABC-1",
      patch: [{ op: "replace", old_string: "old", new_string: "new" }],
      links: [{ url: "https://example.com", title: "Example" }],
    })
  ).json();
  assert.equal(typeof reply.incomplete, "string");
  assert.equal(reply.id, "P-ABC-1");
  const update = api.requests.find((request) => request.query.includes("projectUpdate("));
  assert.deepEqual(update?.variables.input, { content: "new" });
});

void test("a write naming several objects is refused before anything is changed", async () => {
  const two = connection([storedProject, { ...storedProject, id: "project-2" }]);
  const api = connect((request) =>
    request.query.includes("projectStatuses") ? {} : { projects: two },
  );
  for (const [name, input] of [
    ["save_project", { id: "Tooling", name: "x" }],
    ["save_milestone", { project: "Tooling", name: "x" }],
    ["save_status_update", { type: "project", project: "Tooling", body: "x" }],
  ] as const)
    assert.equal((await api.call(name, input)).isError, true, name);
  assert.equal(
    api.requests.some((request) => request.query.startsWith("mutation")),
    false,
  );
});

void test("status updates are read, saved and archived when the old operations are gone", async () => {
  const update = {
    id: "update-1",
    body: "On track",
    health: "onTrack",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    url: "https://linear.app/example/update/1",
    user: { id: "user-1", name: "Alex" },
    project: { id: storedProject.id, name: "Tooling" },
  };
  const api = connect((request) => {
    if (request.name === "LinearStatusUpdates") return { projectUpdates: connection([update]) };
    if (request.query.includes("projectUpdateArchive"))
      return { projectUpdateArchive: { success: true } };
    return { projectUpdateUpdate: { success: true }, projects: connection([storedProject]) };
  });
  assert.deepEqual((await api.call("get_status_updates", { type: "project" })).json(), {
    statusUpdates: [update],
    hasNextPage: false,
  });
  assert.deepEqual(
    (await api.call("delete_status_update", { type: "project", id: "update-1" })).json(),
    { success: true, id: "update-1" },
  );
});
