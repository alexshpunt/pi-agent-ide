import assert from "node:assert/strict";
import { test } from "node:test";
import { LinearApiClient } from "#axi/api/client.ts";
import { applyPatch, v4aDiff } from "#axi/api/patch.ts";
import { LinearApiTransport } from "#axi/api/transport.ts";
import { ResourceOperationFailure } from "#axi/lib/resource-failure.ts";
import type { InputRecord, McpResult } from "#axi/types.ts";

interface Request {
  name: string;
  query: string;
  variables: Record<string, unknown>;
}

/** An answer of the fake API: response data, a whole response, or a lost connection. */
type Answer = Record<string, unknown> | Response | Error;

function connect(
  answer: (request: Request) => Answer,
  options: { native?: boolean; mcp?: (name: string, input: InputRecord) => McpResult } = {},
) {
  const requests: Request[] = [];
  const oldCalls: Array<{ name: string; input: InputRecord }> = [];
  const api = new LinearApiTransport({
    tokenProvider: { getToken: async () => "token", clearCache: async () => {} },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init?.body as string) as Omit<Request, "name">;
      const { query, variables } = body;
      const request = { name: /^\w+ (\w+)/u.exec(query)?.[1] ?? "", query, variables };
      requests.push(request);
      const answered = answer(request);
      if (answered instanceof Error) throw answered;
      return answered instanceof Response ? answered : Response.json({ data: answered });
    },
  });
  const client = new LinearApiClient({
    api,
    usesApi: async () => options.native ?? true,
    mcp: {
      listTools: async () => [],
      callTool: async (name, input) => {
        oldCalls.push({ name, input });
        if (!options.mcp) throw new ResourceOperationFailure("OPERATION", "NOT_OFFERED");
        return options.mcp(name, input);
      },
    },
  });
  const call = async (name: string, input: InputRecord) => {
    const result = await client.callTool(name, input);
    const text = result.content?.[0]?.text ?? "";
    const json = () => JSON.parse(text) as Record<string, unknown>;
    return { isError: result.isError ?? false, text, json };
  };
  return { call, requests, oldCalls };
}

const failed = (status: number, code: string) =>
  Response.json({ errors: [{ message: "failed", extensions: { code } }] }, { status });
const missing = (entity: string) =>
  Response.json({
    errors: [
      {
        message: `Entity not found: ${entity}`,
        extensions: { userPresentableMessage: `Could not find referenced ${entity}.` },
      },
    ],
  });
const reason = (expected: string, effect?: string) => (error: unknown) => {
  assert.ok(error instanceof ResourceOperationFailure);
  assert.equal(error.reason, expected);
  if (effect) assert.equal(error.effect, effect);
  return true;
};

const DESCRIPTION = "## Goal\n\nShip it.\n\n## Notes\n\nShip it.";
const storedIssue = {
  id: "11111111-1111-4111-8111-111111111111",
  identifier: "ABC-1",
  title: "Example",
  description: DESCRIPTION,
  priority: 2,
  priorityLabel: "High",
  url: "https://linear.app/example/issue/ABC-1/example",
  branchName: "abc-1-example",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  archivedAt: null,
  completedAt: null,
  startedAt: "2026-01-02T00:00:00.000Z",
  canceledAt: null,
  dueDate: null,
  slaStartedAt: null,
  slaMediumRiskAt: null,
  slaHighRiskAt: null,
  slaBreachesAt: null,
  state: { name: "In Progress", type: "started" },
  labels: { nodes: [{ name: "Bug" }] },
  creator: { id: "user-1", name: "Alex" },
  assignee: { id: "user-1", name: "Alex" },
  delegate: null,
  project: { id: "project-1", name: "Tooling" },
  projectMilestone: null,
  cycle: null,
  parent: { identifier: "ABC-0" },
  team: { id: "team-1", name: "Example" },
  attachments: { nodes: [] },
  documents: { nodes: [] },
};
/** The reply the old operation gave for `storedIssue`; unset references are left out. */
const oldIssue = {
  id: "ABC-1",
  uuid: storedIssue.id,
  title: "Example",
  description: DESCRIPTION,
  priority: { value: 2, name: "High" },
  url: storedIssue.url,
  gitBranchName: "abc-1-example",
  createdAt: storedIssue.createdAt,
  updatedAt: storedIssue.updatedAt,
  archivedAt: null,
  completedAt: null,
  startedAt: storedIssue.startedAt,
  canceledAt: null,
  dueDate: null,
  slaStartedAt: null,
  slaMediumRiskAt: null,
  slaHighRiskAt: null,
  slaBreachesAt: null,
  status: "In Progress",
  statusType: "started",
  labels: ["Bug"],
  attachments: [],
  documents: [],
  createdBy: "Alex",
  createdById: "user-1",
  assignee: "Alex",
  assigneeId: "user-1",
  project: "Tooling",
  projectId: "project-1",
  parentId: "ABC-0",
  team: "Example",
  teamId: "team-1",
};

void test("an issue read replies in the old shape, with the relations asked for", async () => {
  const other = (identifier: string) => ({ id: identifier, identifier, title: identifier });
  const api = connect(() => ({
    issue: {
      ...storedIssue,
      estimate: null,
      stateHistory: { nodes: [] },
      relations: {
        nodes: [{ id: "r1", type: "blocks", relatedIssue: other("ABC-2") }],
      },
      inverseRelations: { nodes: [{ id: "r2", type: "blocks", issue: other("ABC-3") }] },
    },
  }));

  const reply = await api.call("get_issue", { id: "ABC-1", includeRelations: true });

  assert.deepEqual(reply.json(), {
    ...oldIssue,
    estimate: null,
    stateHistory: [],
    relations: {
      blocks: [{ id: "ABC-2", title: "ABC-2" }],
      blockedBy: [{ id: "ABC-3", title: "ABC-3" }],
      relatedTo: [],
      duplicateOf: null,
    },
  });
  assert.equal(api.requests.length, 1);
});

void test("a comment list replies in the old shape and keeps the page cursor", async () => {
  const api = connect(() => ({
    issue: {
      comments: {
        nodes: [
          {
            id: "c1",
            body: "See [log.txt](https://uploads.linear.app/a/b/c)",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            resolvedAt: null,
            quotedText: null,
            parent: { id: "c0" },
            user: null,
            botActor: { id: "bot-1", name: "Bot" },
          },
        ],
        pageInfo: { hasNextPage: true, endCursor: "next" },
      },
    },
  }));

  const reply = await api.call("list_comments", { issueId: "ABC-1" });

  assert.deepEqual(reply.json(), {
    comments: [
      {
        id: "c1",
        body: "See [log.txt](https://uploads.linear.app/a/b/c)",
        attachments: [{ title: "log.txt", url: "https://uploads.linear.app/a/b/c" }],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        parentId: "c0",
        resolvedAt: null,
        quotedText: null,
        author: { id: "bot-1", name: "Bot" },
        onBehalfOf: null,
      },
    ],
    hasNextPage: true,
    cursor: "next",
  });
});

void test("a missing issue is the old error reply, without trying the old operation", async () => {
  const api = connect(() => missing("Issue"));

  const reply = await api.call("get_issue", { id: "ABC-999" });

  assert.equal(reply.isError, true);
  assert.equal(reply.json().message, "Could not find referenced Issue.");
  assert.equal(api.oldCalls.length, 0);
});

void test("a failed read falls back to the old operation while it is offered", async () => {
  const old = { content: [{ type: "text", text: "{}" }] };
  const api = connect(() => failed(500, "INTERNAL_SERVER_ERROR"), { mcp: () => old });

  assert.equal((await api.call("get_issue", { id: "ABC-1" })).text, "{}");
  assert.deepEqual(api.oldCalls, [{ name: "get_issue", input: { id: "ABC-1" } }]);

  const gone = connect(() => failed(500, "INTERNAL_SERVER_ERROR"));
  await assert.rejects(gone.call("get_issue", { id: "ABC-1" }), (error: Error) =>
    error.message.includes("GRAPHQL"),
  );
});

void test("a rate limit or refused authorization never reaches the old operation", async () => {
  for (const [response, expected] of [
    [() => failed(400, "RATELIMITED"), "RATE_LIMITED"],
    [() => failed(401, "AUTHENTICATION_ERROR"), "AUTH_REQUIRED"],
    [() => failed(403, "FORBIDDEN"), "PERMISSION_DENIED"],
  ] as const) {
    const api = connect(response, { mcp: () => ({ content: [] }) });
    await assert.rejects(api.call("get_issue", { id: "ABC-1" }), (error: Error) =>
      error.message.includes(expected),
    );
    assert.equal(api.oldCalls.length, 0);
  }
});

void test("a connection without API access stays on the old operations and says what still works", async () => {
  const api = connect(() => assert.fail("no API request"), { native: false });

  await assert.rejects(api.call("save_issue", { id: "ABC-1" }), (error: Error) => {
    assert.ok(reason("NOT_OFFERED", "not-applied")(error));
    return error.message.includes("LINEAR_SAVE_ISSUE_SIGN_IN_NO_LONGER_OFFERED");
  });
  assert.equal(api.oldCalls.length, 1);
});

void test("unassigned issues and a team with its sub-teams are filtered by Linear", async () => {
  const api = connect(() => ({ issues: { nodes: [], pageInfo: { hasNextPage: false } } }));

  await api.call("list_issues", { team: "EX", includeSubTeams: true, assignee: null });

  const team = { or: [{ name: { eqIgnoreCase: "EX" } }, { key: { eqIgnoreCase: "EX" } }] };
  assert.deepEqual(api.requests[0]?.variables.filter, {
    and: [{ team: { or: [team, { ancestors: { some: team } }] } }, { assignee: { null: true } }],
  });
});

void test("a comment on a project uses the API once the old operation is gone", async () => {
  const api = connect((request) =>
    request.name === "LinearParentNamed"
      ? { projects: { nodes: [{ id: "project-1" }] } }
      : {
          commentCreate: {
            success: true,
            comment: { id: "comment-1", body: "Hello", createdAt: "2026-01-01T00:00:00.000Z" },
          },
        },
  );

  const result = await api.call("save_comment", { projectId: "Tooling", body: "Hello" });

  assert.equal(api.oldCalls.length, 1);
  const input = api.requests.at(-1)?.variables.input as Record<string, unknown>;
  assert.equal(input.projectId, "project-1");
  assert.equal(result.json().id, "comment-1");
});

void test("a comment on an unknown parent is refused without Linear's words", async () => {
  const api = connect(() => missing("SERVER-WORDS"));

  const result = await api.call("save_comment", { projectId: storedIssue.id, body: "Hello" });

  assert.equal(result.isError, true);
  assert.match(result.text, new RegExp(storedIssue.id));
  assert.doesNotMatch(result.text, /SERVER-WORDS/);
});

void test("a new issue from a template keeps the template's labels beside the given ones", async () => {
  const api = connect((request) => {
    if (request.name === "LinearReferences")
      return { r0: { nodes: [{ id: "team-1" }] }, r1: { nodes: [{ id: "label-given" }] } };
    if (request.name === "LinearTemplates")
      return {
        templates: [
          {
            id: "template-1",
            name: "Bug report",
            type: "issue",
            team: null,
            templateData: JSON.stringify({ labelIds: ["label-template"] }),
          },
        ],
      };
    return { issueCreate: { success: true, issue: storedIssue } };
  });

  await api.call("save_issue", {
    team: "EX",
    template: "bug report",
    labels: ["Bug"],
    description: "",
  });

  const input = api.requests.at(-1)?.variables.input as Record<string, unknown>;
  assert.equal(input.templateId, "template-1");
  assert.deepEqual(input.labelIds, ["label-template", "label-given"]);
  assert.equal("description" in input, false);
  assert.equal("title" in input, false);
});

void test("a project identifier filters the list in the same request", async () => {
  const api = connect(() => ({ issues: { nodes: [], pageInfo: { hasNextPage: false } } }));

  await api.call("list_issues", { project: "P-ENG-123" });

  assert.equal(api.requests.length, 1);
  assert.deepEqual(api.requests[0]?.variables.filter, {
    and: [{ project: { id: { eq: "P-ENG-123" } } }],
  });
});

const storedDocument = {
  id: "33333333-3333-4333-8333-333333333333",
  title: "Plan",
  content: "x".repeat(600),
  icon: null,
  color: null,
  url: "https://linear.app/example/document/plan-abc123",
  slugId: "abc123",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  archivedAt: null,
  creator: { id: "user-1", name: "Alex" },
  updatedBy: null,
  project: null,
  initiative: null,
  team: null,
  issue: { identifier: "ABC-1", title: "Example" },
  cycle: null,
  personalUser: null,
  isWorkspaceLevel: false,
  parentDocument: null,
  sharedWith: [],
};

void test("a document is read whole with its sub-documents, and cut short in a list", async () => {
  const api = connect((request) =>
    request.name === "LinearDocument"
      ? {
          document: storedDocument,
          documents: {
            nodes: [{ id: "child-1", title: "Part" }],
            pageInfo: { hasNextPage: false },
          },
        }
      : { documents: { nodes: [storedDocument], pageInfo: { hasNextPage: false } } },
  );

  const one = (await api.call("get_document", { id: "plan-abc123" })).json();
  const many = (await api.call("list_documents", { fields: ["content", "issue"] })).json();

  assert.equal(api.requests.length, 2);
  assert.deepEqual(api.requests[0]?.variables.children, {
    parentDocument: { slugId: { eq: "abc123" } },
  });
  assert.equal(one.content, storedDocument.content);
  assert.equal(one.private, false);
  assert.deepEqual(one.issue, { id: "ABC-1", title: "Example" });
  assert.deepEqual(one.subDocuments, [{ id: "child-1", title: "Part" }]);
  const [listed] = many.documents as Array<Record<string, string>>;
  assert.ok(listed);
  assert.deepEqual(Object.keys(listed), ["content", "issue", "id"]);
  assert.equal(listed.content.length, 500);
});

void test("teams, members and templates are answered in the old shapes", async () => {
  const team = {
    id: "team-1",
    key: "EX",
    name: "Example",
    displayName: "Example",
    icon: null,
    description: null,
    visibility: "public",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    parent: null,
  };
  const api = connect((request) => {
    if (request.name === "LinearTeam") return { teams: { nodes: [team] } };
    if (request.name === "LinearMembers")
      return {
        teams: {
          nodes: [
            {
              members: {
                nodes: [{ id: "user-1", name: "Alex", admin: true, guest: false, active: true }],
                pageInfo: { hasNextPage: false },
              },
            },
          ],
        },
      };
    return {
      templates: [
        {
          id: "template-1",
          name: "Bug report",
          type: "issue",
          description: null,
          updatedAt: "2026-01-01T00:00:00.000Z",
          team: { id: "team-1", key: "EX", name: "Example" },
          templateData: JSON.stringify({ title: "Broken", priority: 2, descriptionData: {} }),
          content: "Steps",
        },
      ],
    };
  });

  const found = (await api.call("get_team", { query: "EX" })).json();
  const members = (await api.call("list_users", { team: "EX" })).json();
  const template = (await api.call("get_template", { id: "bug report" })).json();

  assert.equal(found.parentId, null);
  const [member] = members.users as Array<Record<string, unknown>>;
  assert.ok(member);
  assert.equal(member.isAdmin, true);
  assert.equal("teams" in member, false);
  assert.equal(template.scope, "EX");
  assert.deepEqual(template.content, {
    title: "Broken",
    description: "Steps",
    priority: { value: 2, name: "High" },
  });
});

void test("once the old operation is gone, an upload is prepared with the headers it needs", async () => {
  const api = connect((request) =>
    request.name === "LinearIssueId"
      ? { issue: { id: "issue-1" } }
      : {
          fileUpload: {
            success: true,
            uploadFile: {
              assetUrl: "https://uploads.linear.app/a",
              uploadUrl: "https://storage.example/a",
              headers: [{ key: "x-goog-content-length-range", value: "5,5" }],
            },
          },
        },
  );

  const reply = (
    await api.call("prepare_attachment_upload", {
      issue: "ABC-1",
      filename: "a.txt",
      contentType: "text/plain",
      size: 5,
    })
  ).json();

  assert.equal(api.oldCalls.length, 1);
  assert.equal(reply.issueId, "issue-1");
  assert.deepEqual(reply.uploadRequest, {
    method: "PUT",
    url: "https://storage.example/a",
    headers: {
      "content-type": "text/plain",
      "cache-control": "public, max-age=31536000",
      "x-goog-content-length-range": "5,5",
    },
  });
});

void test("a label named for an update must match exactly once", async () => {
  const api = connect((request) =>
    request.name === "LinearReferences"
      ? { r0: { nodes: [{ id: "label-1" }, { id: "label-2" }] } }
      : assert.fail(request.query),
  );

  const reply = await api.call("save_issue_label", { id: "Bug", color: "#000000" });

  assert.equal(reply.isError, true);
  assert.ok(api.requests.every((request) => request.query.startsWith("query")));
});

void test("inputs that would overwrite each other refuse the save before any request", async () => {
  const api = connect(() => assert.fail("no API request"));
  for (const input of [
    { id: "ABC-1", description: "New", patch: [{ op: "append", text: "!" }] },
    { id: "ABC-1", labels: ["Bug"], addLabels: ["Docs"] },
  ])
    assert.equal((await api.call("save_issue", input)).isError, true);
});

void test("a new duplicateOf replaces the previous one", async () => {
  const previous = { id: "i2", identifier: "ABC-2", title: "Old target" };
  const api = connect((request) => {
    if (request.name === "LinearCurrent")
      return {
        issue: {
          ...storedIssue,
          relations: { nodes: [{ id: "r1", type: "duplicate", relatedIssue: previous }] },
          inverseRelations: { nodes: [] },
        },
      };
    if (request.name === "LinearReferences")
      return { r0: { nodes: [{ id: "i3", identifier: "ABC-3" }] } };
    if (request.name === "LinearChange") return { issueRelationDelete: { success: true } };
    if (request.name === "LinearCreate")
      return { issueRelationCreate: { success: true, issueRelation: { id: "r2" } } };
    return { issue: storedIssue };
  });

  await api.call("save_issue", { id: "ABC-1", duplicateOf: "ABC-3" });

  const writes = api.requests.filter((request) => request.query.startsWith("mutation"));
  assert.deepEqual(
    writes.map((request) => /issueRelation\w+/u.exec(request.query)?.[0]),
    ["issueRelationDelete", "issueRelationCreate"],
  );
});

const settleCases = [
  { title: "the lost create landed", settle: { comment: { id: "c9", body: "Hi" } } },
  { title: "Linear answered without creating", answer: failed, settle: missing("Comment") },
  { title: "nothing is known", settle: missing("Comment"), lost: true },
] as const;
for (const scenario of settleCases) {
  void test(`an unknown comment create is settled by reading its id, never resent: ${scenario.title}`, async () => {
    const api = connect((request) => {
      if (request.name === "LinearCommented") return { issue: { id: "i1" } };
      if (request.name === "LinearCreate")
        return "answer" in scenario
          ? scenario.answer(500, "INTERNAL_SERVER_ERROR")
          : new TypeError("socket closed");
      return "settle" in scenario && scenario.settle instanceof Response
        ? scenario.settle.clone()
        : scenario.settle;
    });
    const saved = api.call("save_comment", {
      issueId: "11111111-1111-4111-8111-111111111111",
      body: "Hi",
    });

    if ("lost" in scenario) await assert.rejects(saved, { effect: "unknown" });
    else if ("answer" in scenario) await assert.rejects(saved, { effect: "not-applied" });
    else assert.equal((await saved).json().id, "c9");
    const [, create, read] = api.requests;
    assert.deepEqual(
      api.requests.map((request) => request.name),
      ["LinearCommented", "LinearCreate", "LinearSettle"],
    );
    assert.equal((create.variables.input as { id: string }).id, read.variables.id);
    assert.equal(api.oldCalls.length, 0);
  });
}

for (const [shared, input, value] of [
  ["project", { project: "Rollout" }, "Rollout"],
  ["user", { assignee: "Sam" }, "Sam"],
  ["workspace label", { labels: ["Bug"] }, "Bug"],
] as const) {
  void test(`a save naming a ${shared} that several share writes nothing`, async () => {
    const matches = {
      r0: { nodes: [{ id: "team-1" }] },
      r1: { nodes: [{ id: "a" }, { id: "b" }] },
    };
    const api = connect((request) =>
      request.name === "LinearReferences" ? matches : assert.fail(request.query),
    );

    const reply = await api.call("save_issue", { title: "Example", team: "EX", ...input });

    assert.equal(reply.isError, true);
    assert.match(reply.text, /Pass the ID/u);
    assert.ok(reply.text.includes(value));
    assert.equal(api.requests.length, 1);
    assert.equal(api.oldCalls.length, 0);
  });
}

void test("a team key and the team's own label win over namesakes", async () => {
  const api = connect((request) => {
    if (request.name === "LinearReferences")
      return {
        r0: {
          nodes: [
            { id: "team-named-ex", key: "OTHER" },
            { id: "team-1", key: "EX" },
          ],
        },
        r1: {
          nodes: [
            { id: "state-other", name: "Done", position: 0, team: { id: "team-named-ex" } },
            { id: "state-own", name: "Done", position: 1, team: { id: "team-1" } },
          ],
        },
        r2: {
          nodes: [
            { id: "label-workspace", team: null },
            { id: "label-other", team: { id: "team-named-ex" } },
            { id: "label-own", team: { id: "team-1" } },
          ],
        },
      };
    return { issueCreate: { success: true, issue: storedIssue } };
  });

  const reply = await api.call("save_issue", {
    title: "Example",
    team: "ex",
    state: "Done",
    labels: ["Bug"],
  });

  assert.equal(reply.isError, false);
  const input = api.requests.at(-1)?.variables.input as Record<string, unknown>;
  assert.equal(input.teamId, "team-1");
  assert.equal(input.stateId, "state-own");
  assert.deepEqual(input.labelIds, ["label-own"]);
});

void test("a create with a failed second step reports the issue and what is missing", async () => {
  const api = connect((request) => {
    if (request.name === "LinearReferences")
      return request.query.includes("teams(")
        ? { r0: { nodes: [{ id: "team-1" }] }, r1: { nodes: [{ id: "i2", identifier: "ABC-2" }] } }
        : assert.fail(request.query);
    if (request.name === "LinearCreate" && request.query.includes("issueCreate"))
      return { issueCreate: { success: true, issue: storedIssue } };
    return failed(403, "FORBIDDEN");
  });

  const reply = await api.call("save_issue", {
    title: "Example",
    team: "Example",
    blocks: ["ABC-2"],
  });

  const saved = reply.json();
  assert.equal(reply.isError, false);
  assert.equal(saved.id, "ABC-1");
  assert.match(String(saved.incomplete), /ABC-1.*ABC-2/su);
  assert.equal(api.requests.filter((request) => request.query.includes("issueCreate")).length, 1);
});

void test("a partial save does not repeat Linear's words about the refused step", async () => {
  const api = connect((request) => {
    if (request.name === "LinearReferences")
      return { r0: { nodes: [{ id: "team-1" }] }, r1: { nodes: [{ id: "i2" }] } };
    if (request.name === "LinearCreate" && request.query.includes("issueCreate"))
      return { issueCreate: { success: true, issue: storedIssue } };
    return missing("Zyzzyva");
  });

  const reply = await api.call("save_issue", {
    title: "Example",
    team: "Example",
    blocks: ["ABC-2"],
  });

  const incomplete = String(reply.json().incomplete);
  assert.ok(incomplete.includes("LINEAR_GRAPHQL_FAILED"));
  assert.ok(!incomplete.includes("Zyzzyva"));
});

for (const matches of [[], [{ id: "a" }, { id: "b" }]]) {
  void test(`a comment on a project name with ${matches.length} matches names it`, async () => {
    const api = connect(() => ({ projects: { nodes: matches } }));

    const reply = await api.call("save_comment", { projectId: "Zyzzyva", body: "Hello" });

    assert.equal(reply.isError, true);
    assert.ok(reply.text.includes("Zyzzyva"));
  });
}

void test("a create that cannot be read back still gives the address of the issue", async () => {
  const api = connect((request) => {
    if (request.name === "LinearReferences")
      return { r0: { nodes: [{ id: "team-1" }] }, r1: { nodes: [{ id: "i2" }] } };
    if (request.name === "LinearCreate" && request.query.includes("issueCreate"))
      return { issueCreate: { success: true, issue: storedIssue } };
    if (request.query.startsWith("mutation"))
      return { issueRelationCreate: { success: true, issueRelation: { id: "relation-1" } } };
    return failed(503, "INTERNAL_SERVER_ERROR");
  });

  const reply = await api.call("save_issue", {
    title: "Example",
    team: "Example",
    blocks: ["ABC-2"],
  });

  const saved = reply.json();
  assert.equal(reply.isError, false);
  assert.equal(saved.url, storedIssue.url);
  assert.equal(typeof saved.incomplete, "string");
});

void test("an issue read continues every list that has more than one page", async () => {
  const api = connect((request) => {
    if (request.name === "LinearIssue")
      return {
        issue: {
          ...storedIssue,
          labels: { nodes: [{ name: "A" }], pageInfo: { hasNextPage: true, endCursor: "l1" } },
          relations: {
            nodes: [{ id: "r1", type: "blocks", relatedIssue: { identifier: "ABC-2" } }],
            pageInfo: { hasNextPage: true, endCursor: "r1" },
          },
          inverseRelations: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      };
    if (request.variables.after === "l1")
      return { issue: { labels: { nodes: [{ name: "B" }], pageInfo: { hasNextPage: false } } } };
    return {
      issue: {
        relations: {
          nodes: [{ id: "r2", type: "blocks", relatedIssue: { identifier: "ABC-3" } }],
          pageInfo: { hasNextPage: false },
        },
      },
    };
  });

  const reply = await api.call("get_issue", { id: "ABC-1", includeRelations: true });

  const issue = reply.json() as { labels: string[]; relations: { blocks: Array<{ id: string }> } };
  assert.deepEqual(issue.labels, ["A", "B"]);
  assert.deepEqual(
    issue.relations.blocks.map((other) => other.id),
    ["ABC-2", "ABC-3"],
  );
  assert.equal(api.requests.length, 3);
});

void test("an unresolved name refuses the save before anything is written", async () => {
  const api = connect((request) =>
    request.name === "LinearCurrent" ? { issue: storedIssue } : { r0: { nodes: [] } },
  );

  const reply = await api.call("save_issue", { id: "ABC-1", state: "Nope" });

  assert.equal(reply.text, 'Error: Could not find state "Nope"');
  assert.ok(api.requests.every((request) => request.query.startsWith("query")));
});

void test("input Linear refuses is the old error reply, not an unknown outcome", async () => {
  const api = connect((request) =>
    request.name === "LinearCurrent"
      ? { issue: storedIssue }
      : Response.json({
          errors: [
            {
              message: "Argument Validation Error",
              extensions: { code: "INVALID_INPUT", userPresentableMessage: "priority too high" },
            },
          ],
          data: null,
        }),
  );

  const reply = await api.call("save_issue", { id: "ABC-1", priority: 9 });

  assert.equal(reply.isError, true);
  assert.deepEqual(reply.json(), {
    error: "invalid_request",
    message: "priority too high",
    status: 400,
  });
  assert.equal(api.oldCalls.length, 0);
});

void test("a patch is sent as a diff of the stored text, and refused as a whole if that changed", async () => {
  const patch = [
    { op: "replace", old_string: "Goal\n\nShip it.", new_string: "Goal\n\nShip now." },
  ];
  const current = () => ({ issue: storedIssue });
  const api = connect(current, {
    mcp: () => ({
      isError: true,
      content: [{ type: "text", text: "Content operation 1 (patch) could not be applied: x" }],
    }),
  });

  const reply = await api.call("save_issue", { id: "ABC-1", patch, title: "New" });

  assert.equal(reply.isError, true);
  assert.match(reply.text, /nothing was saved.*changed/su);
  assert.ok(api.requests.every((request) => request.query.startsWith("query")));
  const [sent] = api.oldCalls;
  assert.equal(sent.name, "UpdateIssue");
  assert.deepEqual(sent.input.issue, { id: storedIssue.id });
});

void test("a patch on a line with a mention is diffed against the content that holds the tag", async () => {
  const href = "https://linear.app/example/document/costs-2";
  // `$` in the label must stay literal when the link is written back as the tag.
  const tag = `<document id="d2" label="Costs $& $$" href="${href}" />`;
  const link = `[Costs $& $$](${href})`;
  const api = connect(() => ({ issue: { ...storedIssue, description: `See ${link} today.` } }), {
    mcp: (name) => ({
      content: [
        {
          type: "text",
          text:
            name === "RetrieveEntities"
              ? JSON.stringify({ entities: [{ description: `See ${tag} today.` }] })
              : "{}",
        },
      ],
    }),
  });

  await api.call("save_issue", {
    id: "ABC-1",
    patch: [{ op: "replace", old_string: `${link} today`, new_string: `${link} now` }],
  });

  const sent = api.oldCalls.find((old) => old.name === "UpdateIssue");
  assert.ok(sent);
  const [operation] = sent.input.description as Array<{ value: string }>;
  assert.equal(applyV4a(`See ${tag} today.`, operation.value), `See ${tag} now.`);
});

/** Applies each hunk where its old lines occur, which must be exactly one place. */
function applyV4a(current: string, diff: string): string {
  let lines = current.split("\n");
  for (const hunk of diff.split("\n@@").slice(1)) {
    const body = hunk
      .split("\n")
      .slice(1)
      .filter((line) => !line.startsWith("***"));
    const side = (skip: string) =>
      body.filter((line) => !line.startsWith(skip)).map((line) => line.slice(1));
    const before = side("+");
    const found = lines.flatMap((_line, at) =>
      before.every((text, offset) => lines[at + offset] === text) ? [at] : [],
    );
    assert.equal(found.length, 1, `ambiguous hunk in\n${diff}`);
    lines = lines.toSpliced(found[0] ?? 0, before.length, ...side("-"));
  }
  return lines.join("\n");
}

void test("the diff reaches the patched text even where lines repeat", () => {
  const block = "## Part\n\n* item\n* item\n";
  const current = `${block}\n${block}\n## Middle\n\n${block}end`;
  const edits = [
    [
      {
        op: "replace",
        old_string: "item\n\n## Part",
        new_string: "changed\n\n## Part",
        replace_all: true,
      },
    ],
    [{ op: "append", text: "\nmore" }],
    [{ op: "prepend", text: "top\n" }],
    [{ op: "replace_range", from: "## Middle", to: "end", new_string: "end" }],
    [{ op: "replace", old_string: "## Part", new_string: "## Last", replace_all: true }],
  ];
  for (const patch of edits) {
    const next = applyPatch(current, patch);
    assert.notEqual(next, current);
    assert.equal(applyV4a(current, v4aDiff(current, next)), next);
  }
});

void test("patch operations keep the old matching rules", () => {
  const rejected = (patch: unknown, expected: RegExp) =>
    assert.throws(
      () => applyPatch("one two two", patch),
      (error: Error) => expected.test(error.message),
    );
  rejected([{ op: "replace", old_string: "three", new_string: "x" }], /Operation 1 .*not found/su);
  rejected([{ op: "replace", old_string: "two", new_string: "x" }], /matches 2 locations/u);
  rejected(
    [
      { op: "append", text: "!" },
      { op: "insert_after", anchor: "none", text: "x" },
    ],
    /Operation 2 \(insert_after\)/u,
  );
  assert.equal(
    applyPatch("one two two", [
      { op: "replace", old_string: "two", new_string: "2", replace_all: true },
    ]),
    "one 2 2",
  );
  assert.equal(applyPatch("a b", [{ op: "insert_before", anchor: "b", text: "c " }]), "a c b");
});
