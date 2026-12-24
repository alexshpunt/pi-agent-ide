// Old read operations served by GraphQL. A handler returns undefined for input it cannot express.
import { asArrayOfUnknown, asRecord, type InputRecord } from "#axi/types.ts";
import {
  COMMENT_FIELDS,
  commentReply,
  DEFAULT_ISSUE_FIELDS,
  defaultIssue,
  detailedIssue,
  includedSections,
  isIssueList,
  ISSUE_EXTRAS,
  ISSUE_FIELDS,
  ISSUE_HISTORY,
  ISSUE_NEEDS,
  ISSUE_RELATIONS,
  ISSUE_RELEASES,
  issueList,
  issueSelection,
  nodes,
  page,
  PAGE_INFO,
  pickedIssue,
  row,
  type Row,
} from "./shapes.ts";
import { MissingEntity, type Declined, type LinearApi } from "./transport.ts";

export type ReadHandler = (api: LinearApi, input: InputRecord) => Promise<unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isUuid = (value: string): boolean => UUID.test(value);
const IDENTIFIER = /^([A-Za-z][A-Za-z0-9]*)-([1-9]\d*)$/u;
const LIMIT = 250;

/** Text of an input given as a string or number; other types cannot be expressed. */
export function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== ""
    ? value
    : typeof value === "number"
      ? String(value)
      : undefined;
}

/** True when every given input is one this handler understands. */
export function accepts(input: InputRecord, keys: readonly string[]): boolean {
  return Object.entries(input).every(([key, value]) => value === undefined || keys.includes(key));
}

const same = (value: string) => ({ eqIgnoreCase: value });

export function teamFilter(value: string): Row {
  return isUuid(value)
    ? { id: { eq: value } }
    : { or: [{ name: same(value) }, { key: same(value) }] };
}

export function userFilter(value: string): Row {
  if (value === "me") return { isMe: { eq: true } };
  if (isUuid(value)) return { id: { eq: value } };
  return { or: [{ name: same(value) }, { displayName: same(value) }, { email: same(value) }] };
}

export function issueFilter(value: string): Row | undefined {
  if (isUuid(value)) return { id: { eq: value } };
  const match = IDENTIFIER.exec(value);
  if (match) return { team: { key: same(match[1]) }, number: { eq: Number(match[2]) } };
}

/** A project identifier such as `P-ENG-123`, which the public API cannot look up. */
const PROJECT_IDENTIFIER = /^P-[A-Za-z0-9]+-\d+$/iu;

export function projectFilter(value: string): Row | undefined {
  if (isUuid(value)) return { id: { eq: value } };
  if (PROJECT_IDENTIFIER.test(value)) return undefined;
  return { or: [{ name: same(value) }, { slugId: { eq: value.split("-").at(-1) } }] };
}

function cycleFilter(value: string): Row {
  if (isUuid(value)) return { id: { eq: value } };
  return /^\d+$/u.test(value) ? { number: { eq: Number(value) } } : { name: same(value) };
}

const LIST_FILTERS: Record<string, (value: string) => Row | undefined> = {
  // As in the old operation, a team given by id includes its sub-teams.
  team: (value) => ({
    team: isUuid(value)
      ? { or: [{ id: { eq: value } }, { ancestors: { some: { id: { eq: value } } } }] }
      : teamFilter(value),
  }),
  state: (value) => ({
    state: isUuid(value)
      ? { id: { eq: value } }
      : { or: [{ type: { eq: value.toLowerCase() } }, { name: same(value) }] },
  }),
  label: (value) => ({
    labels: { some: isUuid(value) ? { id: { eq: value } } : { name: same(value) } },
  }),
  assignee: (value) => ({ assignee: userFilter(value) }),
  delegate: (value) => ({ delegate: userFilter(value) }),
  creator: (value) => ({ creator: userFilter(value) }),
  project: (value) => {
    const project = projectFilter(value);
    return project && { project };
  },
  cycle: (value) => ({ cycle: cycleFilter(value) }),
  release: (value) => ({ releases: { some: { id: { eq: value } } } }),
  priority: (value) => (/^[0-4]$/u.test(value) ? { priority: { eq: Number(value) } } : undefined),
  createdAt: (value) => ({ createdAt: { gt: value } }),
  updatedAt: (value) => ({ updatedAt: { gt: value } }),
  triagedAt: (value) => ({ triagedAt: { gt: value } }),
  parentId: (value) => {
    const parent = issueFilter(value);
    return parent && { parent };
  },
};

const LIST_DESCRIPTION_LIMIT = 500;
const TRUNCATED = "… (truncated, use `get_issue` for full description)";

function listed(issue: Row, fields: readonly string[] | undefined): Row {
  const reply = fields ? pickedIssue(issue, fields) : defaultIssue(issue);
  const description = reply.description;
  if (typeof description === "string" && description.length > LIST_DESCRIPTION_LIMIT)
    reply.description = description.slice(0, LIST_DESCRIPTION_LIMIT - TRUNCATED.length) + TRUNCATED;
  return reply;
}

/** The requested fields, undefined for the default reply, or null when one cannot be served. */
function requestedFields(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  const fields = asArrayOfUnknown(value);
  if (!fields) return null;
  if (!fields.length) return undefined;
  const known = new Set<unknown>(ISSUE_FIELDS);
  return fields.every((field): field is string => known.has(field)) ? fields : null;
}

const listIssues: ReadHandler = async (api, input) => {
  const { fields: rawFields, limit, cursor, orderBy, includeArchived, query, ...filters } = input;
  const fields = requestedFields(rawFields);
  if (fields === null) return undefined;
  const term = text(query);
  if (query !== undefined && !term) return undefined;
  const release = text(filters.release);
  // Linear filters releases by id only; a slug is looked up first.
  if (release && !isUuid(release)) {
    const data = await api.read("query LinearRelease($id: String!) { release(id: $id) { id } }", {
      id: release,
    });
    filters.release = row(data.release).id;
  }
  const and: Row[] = [];
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined) continue;
    const given = text(value);
    const filter = given === undefined ? undefined : LIST_FILTERS[key]?.(given);
    if (!filter) return undefined;
    and.push(filter);
  }
  // A text query is Linear's full-text search, as in the old operation.
  const [root, termType, termArgument] = term
    ? ["searchIssues", ", $term: String!", "term: $term, "]
    : ["issues", "", ""];
  const data = await api.read(
    `query LinearIssues($filter: IssueFilter, $first: Int!, $after: String, $orderBy: PaginationOrderBy, $includeArchived: Boolean${termType}) {
      ${root}(${termArgument}filter: $filter, first: $first, after: $after, orderBy: $orderBy, includeArchived: $includeArchived) {
        nodes { ${issueSelection(fields ?? DEFAULT_ISSUE_FIELDS)} } ${PAGE_INFO}
      }
    }`,
    {
      ...(term ? { term } : {}),
      filter: and.length ? { and } : undefined,
      first: Math.min(typeof limit === "number" && limit > 0 ? limit : 50, LIMIT),
      after: cursor,
      orderBy: orderBy ?? "updatedAt",
      includeArchived: includeArchived === true,
    },
  );
  return page(
    data[root],
    "issues",
    nodes(data[root]).map((issue) => listed(issue, fields)),
  );
};

/**
 * Reads what the first page of each list left out: a reader takes a list as complete. A further
 * page that fails fails the read, so it goes to the old operation.
 */
async function readRest(api: LinearApi, issue: Row): Promise<void> {
  for (const [name, first] of Object.entries(issue)) {
    if (!isIssueList(name)) continue;
    let info = asRecord(asRecord(first)?.pageInfo);
    if (info?.hasNextPage !== true) continue;
    const all = [...nodes(first)];
    while (info?.hasNextPage === true) {
      const data = await api.read(
        `query LinearIssueMore($id: String!, $after: String) { issue(id: $id) { ${issueList(name, 250, ", after: $after")} } }`,
        { id: issue.id, after: info.endCursor },
      );
      const next = row(row(data.issue)[name]);
      all.push(...nodes(next));
      info = asRecord(next.pageInfo);
    }
    issue[name] = { nodes: all };
  }
}

const getIssue: ReadHandler = async (api, input) => {
  const { id, fields: rawFields, includeRelations, includeReleases, includeCustomerNeeds } = input;
  const fields = requestedFields(rawFields);
  const known = ["id", "fields", "includeRelations", "includeReleases", "includeCustomerNeeds"];
  if (fields === null || !accepts(input, known) || !text(id)) return undefined;
  const included = [
    ...(includeRelations === true ? [ISSUE_RELATIONS] : []),
    ...(includeReleases === true ? [ISSUE_RELEASES] : []),
    ...(includeCustomerNeeds === true ? [ISSUE_NEEDS] : []),
  ];
  const selection = [
    ...(fields
      ? [issueSelection(fields)]
      : // The estimate comes along so the caller needs no second request for it.
        [issueSelection([...DEFAULT_ISSUE_FIELDS, "estimate"]), ISSUE_EXTRAS, ISSUE_HISTORY]),
    ...included,
  ].join(" ");
  const data = await api.read(
    `query LinearIssue($id: String!) { issue(id: $id) { ${selection} } }`,
    {
      id,
    },
  );
  const issue = row(data.issue);
  await readRest(api, issue);
  if (!fields) return { ...detailedIssue(issue), estimate: issue.estimate ?? null };
  return { ...pickedIssue(issue, fields), ...includedSections(issue) };
};

const listComments: ReadHandler = async (api, input) => {
  const { issueId, limit, cursor, orderBy } = input;
  if (!accepts(input, ["issueId", "limit", "cursor", "orderBy"]) || !text(issueId))
    return undefined;
  const data = await api.read(
    `query LinearComments($id: String!, $first: Int!, $after: String, $orderBy: PaginationOrderBy) {
      issue(id: $id) { comments(first: $first, after: $after, orderBy: $orderBy) { nodes { ${COMMENT_FIELDS} } ${PAGE_INFO} } }
    }`,
    {
      id: issueId,
      first: Math.min(typeof limit === "number" && limit > 0 ? limit : 50, LIMIT),
      after: cursor,
      orderBy: orderBy ?? "updatedAt",
    },
  );
  const comments = row(data.issue).comments;
  return page(comments, "comments", nodes(comments).map(commentReply));
};

const getWorkspace: ReadHandler = async (api, input) => {
  if (!accepts(input, [])) return undefined;
  const data = await api.read("query LinearWorkspace { organization { id name urlKey } }");
  const organization = row(data.organization);
  return {
    id: organization.id,
    name: organization.name,
    url: `https://linear.app/${String(organization.urlKey)}`,
  };
};

const USER_FIELDS =
  "id name email displayName avatarUrl admin guest active createdAt updatedAt lastSeen statusLabel teams(first: 50) { nodes { id name key } }";

export function userReply(user: Row): Row {
  const status = user.statusLabel;
  const seen = typeof user.lastSeen === "string" ? `Offline (last seen ${user.lastSeen})` : null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    isAdmin: user.admin,
    isGuest: user.guest,
    isActive: user.active,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    status: typeof status === "string" && status !== "" ? status : seen,
    teams: nodes(user.teams),
  };
}

const getUser: ReadHandler = async (api, input) => {
  const query = text(input.query);
  if (!accepts(input, ["query"]) || !query) return undefined;
  if (query === "me") {
    const data = await api.read(`query LinearViewer { viewer { ${USER_FIELDS} } }`);
    return userReply(row(data.viewer));
  }
  const data = await api.read(
    `query LinearUser($filter: UserFilter) { users(filter: $filter, first: 1, includeDisabled: true) { nodes { ${USER_FIELDS} } } }`,
    { filter: userFilter(query) },
  );
  const user = nodes(data.users).at(0);
  if (!user) throw new MissingEntity("Could not find referenced User.");
  return userReply(user);
};

const listStatuses: ReadHandler = async (api, input) => {
  const team = text(input.team);
  if (!accepts(input, ["team"]) || !team) return undefined;
  const data = await api.read(
    "query LinearStatuses($filter: WorkflowStateFilter) { workflowStates(filter: $filter, first: 250) { nodes { id type name } } }",
    { filter: { team: teamFilter(team) } },
  );
  const statuses = nodes(data.workflowStates);
  // Every team has statuses.
  if (!statuses.length) throw new MissingEntity("Could not find referenced Team.");
  return statuses;
};

const getStatus: ReadHandler = async (api, input) => {
  const team = text(input.team);
  const name = text(input.name);
  const id = text(input.id);
  if (!accepts(input, ["team", "name", "id"]) || !team || !(id ?? name)) return undefined;
  const data = await api.read(
    "query LinearStatus($filter: WorkflowStateFilter) { workflowStates(filter: $filter, first: 1) { nodes { id type name } } }",
    {
      filter: {
        team: teamFilter(team),
        ...(id && isUuid(id) ? { id: { eq: id } } : { name: same(name ?? id ?? "") }),
      },
    },
  );
  const status = nodes(data.workflowStates).at(0);
  if (!status) throw new MissingEntity("Could not find referenced WorkflowState.");
  return status;
};

export const LABEL_FIELDS = "id name color description archivedAt";

export function labelReply(label: Row): Row {
  return {
    id: label.id,
    name: label.name,
    color: label.color,
    description: label.description ?? null,
    archivedAt: label.archivedAt ?? null,
  };
}

const listLabels: ReadHandler = async (api, input) => {
  const known = ["team", "name", "cursor", "limit", "orderBy", "includeArchived", "includeGroups"];
  if (!accepts(input, known)) return undefined;
  const team = text(input.team);
  const name = text(input.name);
  const limit = typeof input.limit === "number" && input.limit > 0 ? input.limit : 50;
  // Without a team only workspace labels are listed; a team adds its own.
  const workspace = { team: { null: true } };
  const data = await api.read(
    `query LinearLabels($filter: IssueLabelFilter, $first: Int!, $after: String, $orderBy: PaginationOrderBy, $includeArchived: Boolean) {
      issueLabels(filter: $filter, first: $first, after: $after, orderBy: $orderBy, includeArchived: $includeArchived) { nodes { ${LABEL_FIELDS} } ${PAGE_INFO} }
    }`,
    {
      filter: {
        and: [
          team ? { or: [{ team: teamFilter(team) }, workspace] } : workspace,
          ...(name ? [{ name: same(name) }] : []),
          ...(input.includeGroups === true ? [] : [{ isGroup: { eq: false } }]),
        ],
      },
      first: Math.min(limit, LIMIT),
      after: input.cursor,
      orderBy: input.orderBy ?? "updatedAt",
      includeArchived: input.includeArchived === true,
    },
  );
  return page(data.issueLabels, "labels", nodes(data.issueLabels).map(labelReply));
};

export const READS: Readonly<Record<string, ReadHandler | undefined>> = {
  get_workspace: getWorkspace,
  get_user: getUser,
  get_issue: getIssue,
  list_issues: listIssues,
  list_comments: listComments,
  list_issue_statuses: listStatuses,
  get_issue_status: getStatus,
  list_issue_labels: listLabels,
};

/** The old operations' answer for a request Linear refused, such as a missing object. */
export const declinedReply = (error: Declined): Row => ({
  error: "invalid_request",
  message: error.presentable,
  status: 400,
});
