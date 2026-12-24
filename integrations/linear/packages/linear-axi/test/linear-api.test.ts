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

void test("a project identifier goes to the old operation, which understands it", async () => {
  const api = connect(() => assert.fail("no API request"), { mcp: () => ({ content: [] }) });

  await api.call("list_issues", { project: "P-ENG-123" });
  await api.call("save_issue", { id: "ABC-1", project: "P-ENG-123" });

  assert.deepEqual(
    api.oldCalls.map((old) => old.name),
    ["list_issues", "save_issue"],
  );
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
