// GraphQL selections and their mapping back to the reply shapes of the old MCP operations.
import { asArrayOfUnknown, asRecord } from "#axi/types.ts";

export type Row = Record<string, unknown>;

export const row = (value: unknown): Row => {
  const record = asRecord(value);
  if (!record) throw new Error("LINEAR_INVALID_RESPONSE");
  return record;
};
export const nodes = (connection: unknown): Row[] => {
  const list = asArrayOfUnknown(asRecord(connection)?.nodes);
  if (!list) throw new Error("LINEAR_INVALID_RESPONSE");
  return list.map(row);
};

/** Every entry of a connection: `first` is the page already read, `more` reads the next one. */
export async function allNodes(
  first: unknown,
  more: (after: unknown) => Promise<unknown>,
): Promise<Row[]> {
  const all = [...nodes(first)];
  let info = asRecord(asRecord(first)?.pageInfo);
  while (info?.hasNextPage === true) {
    const next = await more(info.endCursor);
    all.push(...nodes(next));
    info = asRecord(row(next).pageInfo);
  }
  return all;
}

export const ISSUE_FIELDS = [
  "id",
  "uuid",
  "title",
  "description",
  "projectMilestone",
  "priority",
  "estimate",
  "url",
  "gitBranchName",
  "createdAt",
  "updatedAt",
  "archivedAt",
  "completedAt",
  "startedAt",
  "canceledAt",
  "startedTriageAt",
  "triagedAt",
  "dueDate",
  "slaStartedAt",
  "slaMediumRiskAt",
  "slaHighRiskAt",
  "slaBreachesAt",
  "slaType",
  "status",
  "statusType",
  "labels",
  "createdBy",
  "createdById",
  "assignee",
  "assigneeId",
  "delegate",
  "delegateId",
  "project",
  "projectId",
  "parentId",
  "team",
  "teamId",
  "cycleId",
] as const;

const PLAIN_FIELDS = new Set([
  "title",
  "description",
  "url",
  "createdAt",
  "updatedAt",
  "archivedAt",
  "completedAt",
  "startedAt",
  "canceledAt",
  "startedTriageAt",
  "triagedAt",
  "dueDate",
  "slaStartedAt",
  "slaMediumRiskAt",
  "slaHighRiskAt",
  "slaBreachesAt",
  "slaType",
  "estimate",
]);
/** Fields a default reply leaves out instead of returning null. */
const OMITTED_WHEN_UNSET = new Set([
  "projectMilestone",
  "createdBy",
  "createdById",
  "assignee",
  "assigneeId",
  "delegate",
  "delegateId",
  "project",
  "projectId",
  "parentId",
  "cycleId",
]);
export const DEFAULT_ISSUE_FIELDS: readonly string[] = ISSUE_FIELDS.filter(
  (field) => !["estimate", "slaType", "startedTriageAt", "triagedAt"].includes(field),
);

export const PAGE_INFO = "pageInfo { hasNextPage endCursor }";

/** The lists of an issue: the size of the first page and what is selected of each entry. */
const ISSUE_LISTS = {
  labels: [20, "name"],
  attachments: [50, "id title subtitle url"],
  documents: [50, "id title"],
  stateHistory: [50, "state { id name type } startedAt endedAt"],
  relations: [50, "id type relatedIssue { id identifier title }"],
  inverseRelations: [50, "id type issue { id identifier title }"],
  needs: [25, "id body priority customer { id name }"],
  releases: [25, "id name version"],
} as const;

export type IssueList = keyof typeof ISSUE_LISTS;

export const isIssueList = (name: string): name is IssueList => Object.hasOwn(ISSUE_LISTS, name);

/** One page of an issue list; `pageInfo` tells whether the reply has to go on. */
export function issueList(name: IssueList, first?: number, after = ""): string {
  const [size, fields] = ISSUE_LISTS[name];
  return `${name}(first: ${first ?? size}${after}) { nodes { ${fields} } ${PAGE_INFO} }`;
}

const NESTED: ReadonlyArray<[fields: string[], selection: string]> = [
  [["status", "statusType"], "state { name type }"],
  [["labels"], issueList("labels")],
  [["createdBy", "createdById"], "creator { id name }"],
  [["assignee", "assigneeId"], "assignee { id name }"],
  [["delegate", "delegateId"], "delegate { id name }"],
  [["project", "projectId"], "project { id name }"],
  [["projectMilestone"], "projectMilestone { id name }"],
  [["cycleId"], "cycle { id }"],
  [["parentId"], "parent { identifier }"],
  [["team", "teamId"], "team { id name }"],
];

/** Selects only what the requested reply fields need, to keep query complexity low. */
export function issueSelection(fields: readonly string[]): string {
  const wanted = new Set(fields);
  const selected = ["id", "identifier"];
  for (const field of PLAIN_FIELDS) if (wanted.has(field)) selected.push(field);
  if (wanted.has("priority")) selected.push("priority priorityLabel");
  if (wanted.has("gitBranchName")) selected.push("branchName");
  for (const [names, selection] of NESTED)
    if (names.some((name) => wanted.has(name))) selected.push(selection);
  return selected.join(" ");
}

const nested = (value: unknown, part: string) => asRecord(value)?.[part];
/** Reply fields that are not the GraphQL property of the same name. */
const ISSUE_VALUES: Readonly<Record<string, ((issue: Row) => unknown) | undefined>> = {
  uuid: (issue) => issue.id,
  description: (issue) => issue.description ?? "",
  priority: (issue) => ({ value: issue.priority, name: issue.priorityLabel }),
  gitBranchName: (issue) => issue.branchName,
  status: (issue) => nested(issue.state, "name"),
  statusType: (issue) => nested(issue.state, "type"),
  labels: (issue) => nodes(issue.labels).map((label) => label.name),
  createdBy: (issue) => nested(issue.creator, "name"),
  createdById: (issue) => nested(issue.creator, "id"),
  assignee: (issue) => nested(issue.assignee, "name"),
  assigneeId: (issue) => nested(issue.assignee, "id"),
  delegate: (issue) => nested(issue.delegate, "name"),
  delegateId: (issue) => nested(issue.delegate, "id"),
  project: (issue) => nested(issue.project, "name"),
  projectId: (issue) => nested(issue.project, "id"),
  projectMilestone: (issue) => {
    const milestone = asRecord(issue.projectMilestone);
    return milestone ? { id: milestone.id, name: milestone.name } : undefined;
  },
  parentId: (issue) => nested(issue.parent, "identifier"),
  team: (issue) => nested(issue.team, "name"),
  teamId: (issue) => nested(issue.team, "id"),
  cycleId: (issue) => nested(issue.cycle, "id"),
};

function issueValue(issue: Row, field: string): unknown {
  const value = ISSUE_VALUES[field];
  return value ? value(issue) : issue[field];
}

/** The reply to a request with `fields`: exactly those, null when unset, then `id`. */
export function pickedIssue(issue: Row, fields: readonly string[]): Row {
  const reply: Row = {};
  for (const field of fields) if (field !== "id") reply[field] = issueValue(issue, field) ?? null;
  return { ...reply, id: issue.identifier };
}

export function defaultIssue(issue: Row, fields = DEFAULT_ISSUE_FIELDS): Row {
  const reply: Row = {};
  for (const field of fields) {
    const value = field === "id" ? issue.identifier : issueValue(issue, field);
    if (value !== undefined && value !== null) reply[field] = value;
    else if (!OMITTED_WHEN_UNSET.has(field)) reply[field] = null;
  }
  return reply;
}

export const ISSUE_EXTRAS = `${issueList("attachments")} ${issueList("documents")}`;
export const ISSUE_HISTORY = issueList("stateHistory");
const relationsSelection = (first?: number): string =>
  `${issueList("relations", first)} ${issueList("inverseRelations", first)}`;
export const ISSUE_RELATIONS = relationsSelection();
/** A removal has to see every relation, so a write takes Linear's largest page. */
export const ALL_ISSUE_RELATIONS = relationsSelection(250);
export const ISSUE_NEEDS = issueList("needs");
export const ISSUE_RELEASES = issueList("releases");

export interface Relation {
  id: string;
  kind: "blocks" | "blockedBy" | "relatedTo" | "duplicateOf";
  other: Row;
}

/** Relations seen from this issue; an inverse duplicate has no name in the old reply. */
export function relationsOf(issue: Row): Relation[] {
  const found: Relation[] = [];
  const add = (item: Row, other: unknown, kind: Relation["kind"] | undefined) => {
    if (kind) found.push({ id: String(item.id), kind, other: row(other) });
  };
  const forward: Record<string, Relation["kind"]> = {
    blocks: "blocks",
    related: "relatedTo",
    duplicate: "duplicateOf",
  };
  const inverse: Record<string, Relation["kind"]> = { blocks: "blockedBy", related: "relatedTo" };
  for (const item of nodes(issue.relations))
    add(item, item.relatedIssue, forward[String(item.type)]);
  for (const item of nodes(issue.inverseRelations))
    add(item, item.issue, inverse[String(item.type)]);
  return found;
}

function relationReply(issue: Row): Row {
  const relations = relationsOf(issue);
  const list = (kind: Relation["kind"]) =>
    relations
      .filter((relation) => relation.kind === kind)
      .map(({ other }) => ({ id: other.identifier, title: other.title }));
  return {
    blocks: list("blocks"),
    blockedBy: list("blockedBy"),
    relatedTo: list("relatedTo"),
    duplicateOf: list("duplicateOf")[0] ?? null,
  };
}

/** Sections a caller asks for explicitly; only the selected ones are present. */
export function includedSections(issue: Row): Row {
  const sections: Row = {};
  if (issue.needs) sections.customerNeeds = nodes(issue.needs);
  if (issue.releases) sections.releases = nodes(issue.releases);
  if (issue.relations) sections.relations = relationReply(issue);
  return sections;
}

/** The `get_issue` reply; `save_issue` returns the same without history and relations. */
export function detailedIssue(issue: Row): Row {
  const extras: Row = {};
  if (issue.attachments) extras.attachments = nodes(issue.attachments);
  if (issue.documents) extras.documents = nodes(issue.documents);
  if (issue.stateHistory)
    extras.stateHistory = nodes(issue.stateHistory).map((span) => ({
      state: span.state,
      startedAt: span.startedAt,
      endedAt: span.endedAt,
    }));
  return { ...defaultIssue(issue), ...extras, ...includedSections(issue) };
}

export const COMMENT_FIELDS =
  "id body createdAt updatedAt resolvedAt quotedText parent { id } user { id name } botActor { id name }";

const UPLOAD_LINK = /!?\[((?:\\.|[^\]\\])*)\]\((https:\/\/uploads\.linear\.app\/[^)\s]+)\)/gu;

export function commentReply(comment: Row): Row {
  const body = typeof comment.body === "string" ? comment.body : "";
  const author = asRecord(comment.user) ?? asRecord(comment.botActor);
  return {
    id: comment.id,
    body,
    attachments: [...body.matchAll(UPLOAD_LINK)].map(([, title, url]) => ({ title, url })),
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    parentId: asRecord(comment.parent)?.id ?? null,
    resolvedAt: comment.resolvedAt ?? null,
    quotedText: comment.quotedText ?? null,
    author: author ? { id: author.id, name: author.name } : null,
    onBehalfOf: null,
  };
}

export function page(connection: unknown, key: string, items: unknown[]): Row {
  const info = row(row(connection).pageInfo);
  return {
    [key]: items,
    hasNextPage: info.hasNextPage === true,
    ...(info.hasNextPage === true ? { cursor: info.endCursor } : {}),
  };
}
