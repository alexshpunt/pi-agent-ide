import { Type } from "typebox";
import { Value } from "typebox/value";
import {
  LinearAxiError,
  queryLinear,
  runLinearAxi,
  toonFields,
  withTextFile,
  type LinearAxiContext,
} from "pi-agent-ide/api/linear-axi";
import { wordsOf } from "pi-agent-ide/api/address-lines";
import { AgentDataError } from "#agent-data/errors.ts";
import type { LinearIssueFilter, LinearOperations, LinearReceipt } from "./provider.ts";

const named = Type.Union([Type.Object({ name: Type.String() }), Type.Null()]);
const issuesSchema = Type.Object({
  issues: Type.Object({
    nodes: Type.Array(
      Type.Object({
        id: Type.String(),
        title: Type.String(),
        description: Type.Union([Type.String(), Type.Null()]),
        createdAt: Type.String(),
        updatedAt: Type.String(),
        url: Type.String(),
        state: Type.Object({ name: Type.String(), type: Type.String() }),
        assignee: named,
        labels: Type.Object({ nodes: Type.Array(Type.Object({ name: Type.String() })) }),
      }),
    ),
    pageInfo: Type.Object({
      hasNextPage: Type.Boolean(),
      endCursor: Type.Union([Type.String(), Type.Null()]),
    }),
  }),
});
const ISSUES = `query($filter:IssueFilter,$first:Int,$after:String){
  issues(first:$first,after:$after,filter:$filter,orderBy:createdAt){
    nodes{id:identifier title description createdAt updatedAt url state{name type} assignee{name} labels{nodes{name}}}
    pageInfo{hasNextPage endCursor}}}`;

/** Linear counts the cost of a query by its page size. */
const PAGE = 50;

/** Linear's operations through the program `linear-axi`, which owns the login and the requests. */
export function createLinearOperations(options: {
  readonly workspace: string;
  readonly cwd: string;
}): LinearOperations {
  const { workspace, cwd } = options;
  const contextOf = (signal?: AbortSignal): LinearAxiContext => ({
    cwd,
    usageSource: "task",
    ...(signal !== undefined && { signal }),
  });
  return {
    async invoke(operation, input, signal) {
      const args = ["resources", "invoke", operation, "--workspace", workspace, "--input-file"];
      try {
        const output = await withTextFile(JSON.stringify(input), (file) =>
          runLinearAxi([...args, file], contextOf(signal)),
        );
        const { effect, data, error } = toonFields(output, "invocation");
        return {
          effect: effect === "applied" || effect === "not-applied" ? effect : "unknown",
          ...(data === undefined ? {} : { data: JSON.parse(data) as unknown }),
          ...(error === undefined ? {} : { error }),
        };
      } catch (error) {
        return failure(error, /^(?:get|list)_/u.test(operation));
      }
    },
    async issues(filter, { limit, cursor }, signal) {
      const nodes: unknown[] = [];
      let after = cursor ?? null;
      try {
        do {
          const { issues } = await queryLinear(
            (data) => Value.Parse(issuesSchema, data),
            ISSUES,
            { filter: filterOf(filter), first: Math.min(PAGE, limit - nodes.length), after },
            contextOf(signal),
            workspace,
          );
          for (const { state, assignee, labels, ...issue } of issues.nodes)
            nodes.push({
              ...issue,
              status: state.name,
              statusType: state.type,
              ...(assignee ? { assignee: assignee.name } : {}),
              labels: labels.nodes.map(({ name }) => name),
            });
          after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
        } while (after !== null && nodes.length < limit);
      } catch (error) {
        return failure(error, true);
      }
      return {
        effect: "applied",
        data: { issues: nodes, hasNextPage: after !== null, ...(after ? { cursor: after } : {}) },
      };
    },
  };
}

function filterOf({ team, project, status, label, assignee, query }: LinearIssueFilter): unknown {
  const is = (value: string) => ({ eqIgnoreCase: value });
  const has = (word: string) => ({ containsIgnoreCase: word });
  const isId = (value: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);
  return {
    team: { or: [{ key: is(team) }, { name: is(team) }] },
    ...(project !== undefined && {
      project: isId(project)
        ? { id: { eq: project } }
        : { or: [{ name: is(project) }, { slugId: { eq: project } }] },
    }),
    ...(status !== undefined && { state: { name: is(status) } }),
    ...(label !== undefined && { labels: { some: { name: is(label) } } }),
    ...(assignee !== undefined && {
      assignee:
        assignee === "me"
          ? { isMe: { eq: true } }
          : {
              or: [{ name: is(assignee) }, { displayName: is(assignee) }, { email: is(assignee) }],
            },
    }),
    and: wordsOf(query ?? "").map((word) => ({
      or: [{ title: has(word) }, { description: has(word) }],
    })),
  };
}

/** What a failed call of `linear-axi` did to Linear. */
function failure(error: unknown, readOnly: boolean): LinearReceipt {
  if (!(error instanceof LinearAxiError)) throw error;
  const code = error.code ?? "LINEAR_AXI_FAILED";
  if (code === "LINEAR_AXI_NOT_FOUND")
    throw new AgentDataError("AGENT_DATA_NOT_CONFIGURED", error.message);
  // The call ended before it reached the operation.
  const early = /^LINEAR_(?:CAPABILITIES|WORKSPACE)_|_NO_LONGER_OFFERED$/u.test(code);
  return {
    effect: readOnly || early || error.effect === "not-applied" ? "not-applied" : "unknown",
    error: code,
  };
}
