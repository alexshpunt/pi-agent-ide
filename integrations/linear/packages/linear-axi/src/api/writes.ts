// Old write operations served by GraphQL. A handler returns undefined for input it cannot express.
import { randomUUID } from "node:crypto";
import { asArrayOfUnknown, asRecord, type InputRecord } from "#axi/types.ts";
import { ResourceOperationFailure, resourceOperationFailure } from "#axi/lib/resource-failure.ts";
import {
  accepts,
  isUuid,
  issueFilter,
  LABEL_FIELDS,
  labelReply,
  entityFilter,
  teamFilter,
  userFilter,
} from "./reads.ts";
import { COMMENT_PARENTS, commentParent } from "./parents.ts";
import { addReleaseReferences, templateInput } from "./templates.ts";
import {
  applyPatch,
  hasMention,
  PatchRejected,
  storedMentions,
  unsigned,
  v4aDiff,
} from "./patch.ts";
import {
  COMMENT_FIELDS,
  commentReply,
  DEFAULT_ISSUE_FIELDS,
  detailedIssue,
  ISSUE_EXTRAS,
  ALL_ISSUE_RELATIONS,
  issueSelection,
  nodes,
  relationsOf,
  row,
  type Relation,
  type Row,
} from "./shapes.ts";
import {
  Declined,
  LinearMissingEntity,
  MissingEntity,
  WriteFailed,
  type LinearApi,
} from "./transport.ts";

/** An answer the old operations gave as an error text; nothing was written. */
export class Refused extends Error {}

/** Applies a V4A diff to the issue description on Linear's side, or throws `Refused`. */
export type PatchDescription = (issueId: string, diff: string) => Promise<void>;

/** The description as `UpdateIssue` holds it, or undefined when Linear does not serve that form. */
export type StoredDescription = (issueId: string) => Promise<string | undefined>;

export interface WriteContext {
  api: LinearApi;
  patchDescription: PatchDescription;
  storedDescription: StoredDescription;
}

export type WriteHandler = (context: WriteContext, input: InputRecord) => Promise<unknown>;

export const given = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
export const list = (value: unknown): string[] =>
  (asArrayOfUnknown(value) ?? []).map((item) => String(item));

/** Our own sentence for a refusal; Linear's words never qualify. */
export function ownRefusal(error: unknown): string | undefined {
  if (error instanceof Refused || error instanceof PatchRejected)
    return error.message.replace(/^Error: /u, "");
  if (error instanceof MissingEntity && !(error instanceof LinearMissingEntity))
    return error.presentable;
  return undefined;
}

/** A write goes to one object: several matches are refused, not guessed. */
export function sole(found: Row[], what: string): Row | undefined {
  if (found.length > 1) throw new Refused(`Error: Several ${what} match. Pass the ID`);
  return found.at(0);
}

/** The matches with the clearer claim to the name, such as a team of that key, when there are any. */
export function preferred(found: Row[], wins: (item: Row) => boolean): Row[] {
  const winners = found.filter(wins);
  return winners.length ? winners : found;
}

export const keyIs =
  (value: string) =>
  (team: unknown): boolean =>
    String(asRecord(team)?.key).toLowerCase() === value.toLowerCase();

/**
 * Create with an id chosen here. When the outcome is unknown, a read of that id settles it;
 * the create is never sent again.
 */
export async function create(
  api: LinearApi,
  entity: string,
  selection: string,
  input: Row,
): Promise<Row> {
  const id = randomUUID();
  const mutation = `${entity}Create`;
  const type = `${mutation.charAt(0).toUpperCase()}${mutation.slice(1)}Input`;
  try {
    const data = await api.write(
      `mutation LinearCreate($input: ${type}!) { ${mutation}(input: $input) { success ${entity} { ${selection} } } }`,
      { input: { id, ...input } },
    );
    return row(succeeded(data[mutation])[entity]);
  } catch (error) {
    if (!(error instanceof WriteFailed) || error.failure.effect !== "unknown") throw error;
    let found: Row;
    try {
      const data = await api.read(
        `query LinearSettle($id: String!) { ${entity}(id: $id) { ${selection} } }`,
        { id },
      );
      found = row(data[entity]);
    } catch (settle) {
      // Absence proves nothing about a request that may still be on its way.
      if (!(settle instanceof MissingEntity) || !error.failure.answered) throw error;
      throw new WriteFailed({
        error: new ResourceOperationFailure(
          "OPERATION",
          error.failure.error.reason,
          error.failure.error.rateLimit,
          "not-applied",
        ),
        answered: true,
        effect: "not-applied",
      });
    }
    return found;
  }
}

export function succeeded(payload: unknown): Row {
  const result = row(payload);
  if (result.success !== true) throw new Error("LINEAR_INVALID_RESPONSE");
  return result;
}

export async function mutate(
  api: LinearApi,
  name: string,
  variables: Record<string, [type: string, value: unknown]>,
  selection = "",
): Promise<Row> {
  const names = Object.keys(variables);
  const declared = names.map((key) => `$${key}: ${variables[key]?.[0]}`).join(", ");
  const passed = names.map((key) => `${key}: $${key}`).join(", ");
  const data = await api.write(
    `mutation LinearChange(${declared}) { ${name}(${passed}) { success ${selection} } }`,
    Object.fromEntries(names.map((key) => [key, variables[key]?.[1]])),
  );
  return succeeded(data[name]);
}

/** Lookups by name, gathered into one query; each must match before anything is written. */
export class References {
  private readonly lookups: Array<{
    root: string;
    type: string;
    filter: Row;
    fields: string;
    missing: string;
    use: (found: Row[]) => void;
  }> = [];

  add(
    root: string,
    type: string,
    filter: Row | undefined,
    missing: string,
    use: (found: Row) => void,
    pick: (found: Row[]) => Row | undefined,
    fields = "id",
  ): void {
    if (!filter) throw new Refused(missing);
    this.lookups.push({
      root,
      type,
      filter,
      fields,
      missing,
      use: (found) => {
        const chosen = pick(found);
        if (!chosen) throw new Refused(missing);
        use(chosen);
      },
    });
  }

  async resolve(api: LinearApi): Promise<void> {
    if (!this.lookups.length) return;
    const declared = this.lookups.map((item, at) => `$f${at}: ${item.type}`).join(", ");
    const selected = this.lookups
      .map((item, at) => {
        const archived = item.root === "issues" ? ", includeArchived: true" : "";
        return `r${at}: ${item.root}(filter: $f${at}, first: 10${archived}) { nodes { ${item.fields} } }`;
      })
      .join(" ");
    const data = await api.read(
      `query LinearReferences(${declared}) { ${selected} }`,
      Object.fromEntries(this.lookups.map((item, at) => [`f${at}`, item.filter])),
    );
    this.lookups.forEach((item, at) => item.use(nodes(data[`r${at}`])));
  }
}

const SAVE_ISSUE_KEYS = [
  "id",
  "title",
  "description",
  "patch",
  "team",
  "cycle",
  "milestone",
  "priority",
  "project",
  "state",
  "assignee",
  "delegate",
  "labels",
  "addLabels",
  "removeLabels",
  "dueDate",
  "slaBreachesAt",
  "slaType",
  "parentId",
  "estimate",
  "links",
  "blocks",
  "blockedBy",
  "relatedTo",
  "duplicateOf",
  "removeBlocks",
  "removeBlockedBy",
  "removeRelatedTo",
  "template",
  "setReleases",
  "addReleases",
  "removeReleases",
];

const PLAIN_INPUT = ["title", "priority", "estimate", "dueDate", "slaBreachesAt", "slaType"];

const REPLY = `${issueSelection(DEFAULT_ISSUE_FIELDS)} ${ISSUE_EXTRAS}`;

interface Current {
  id: string;
  identifier: string;
  description: string;
  teamId: string;
  projectId?: string;
  relations: Relation[];
}

const RELATION_INPUTS = [
  "blocks",
  "blockedBy",
  "relatedTo",
  "duplicateOf",
  "removeBlocks",
  "removeBlockedBy",
  "removeRelatedTo",
];

async function currentIssue(api: LinearApi, id: string, input: InputRecord): Promise<Current> {
  const relations = RELATION_INPUTS.some((key) => input[key] !== undefined);
  try {
    const data = await api.read(
      `query LinearCurrent($id: String!) { issue(id: $id) { id identifier description team { id } project { id } ${relations ? ALL_ISSUE_RELATIONS : ""} } }`,
      { id },
      // A patch is matched against the stored text.
      { signed: false },
    );
    const issue = row(data.issue);
    return {
      id: String(issue.id),
      identifier: String(issue.identifier),
      description: typeof issue.description === "string" ? issue.description : "",
      teamId: String(row(issue.team).id),
      ...(issue.project ? { projectId: String(row(issue.project).id) } : {}),
      relations: relations ? relationsOf(issue) : [],
    };
  } catch (error) {
    if (!(error instanceof MissingEntity)) throw error;
    throw new Refused(
      `Error: Could not find issue "${id}". To create a new issue, omit the "id" parameter. The "id" parameter should only be used to update an existing issue.`,
    );
  }
}

interface Step {
  /** What is missing from the issue when this step does not happen. */
  what: string;
  run: () => Promise<unknown>;
}

/** Inputs the old operation refused together, because one would silently overwrite the other. */
const EXCLUSIVE_INPUTS = [
  ["patch", "description"],
  ["labels", "addLabels"],
  ["labels", "removeLabels"],
  ["setReleases", "addReleases"],
  ["setReleases", "removeReleases"],
] as const;

/** Inputs that change something only an existing issue has. */
const UPDATE_ONLY_INPUTS = ["patch", "removeLabels", "removeReleases"] as const;

/** Refuses, before any request, what the old operation refused. */
function checkSaveInput(input: InputRecord): void {
  for (const [first, second] of EXCLUSIVE_INPUTS)
    if (input[first] !== undefined && input[second] !== undefined)
      throw new Refused(`Error: \`${first}\` cannot be combined with \`${second}\`.`);

  if (given(input.id)) {
    if (input.template !== undefined)
      throw new Refused("Error: `template` is only valid when creating an issue.");
    return;
  }
  for (const key of UPDATE_ONLY_INPUTS)
    if (input[key] !== undefined)
      throw new Refused(`Error: \`${key}\` is only valid when updating an issue.`);
  if (!given(input.team) || !(given(input.title) ?? given(input.template)))
    throw new Refused('Error: "title" and "team" are required to create an issue.');
}

/** Looks up the references stored as fields of the issue itself. */
function addFieldReferences(
  references: References,
  input: InputRecord,
  fields: Row,
  team: Row,
  ofTeam: (found: Row[]) => Row[],
  current: Current | undefined,
): void {
  const teamName = given(input.team);
  if (teamName)
    references.add(
      "teams",
      "TeamFilter",
      team,
      `Error: Could not find team "${teamName}"`,
      (found) => {
        fields.teamId = found.id;
      },
      (found) => sole(preferred(found, keyIs(teamName)), `teams named "${teamName}"`),
      "id key",
    );
  const state = given(input.state);
  if (state)
    references.add(
      "workflowStates",
      "WorkflowStateFilter",
      {
        team,
        ...(isUuid(state)
          ? { id: { eq: state } }
          : { or: [{ name: { eqIgnoreCase: state } }, { type: { eq: state.toLowerCase() } }] }),
      },
      `Error: Could not find state "${state}"`,
      (found) => (fields.stateId = found.id),
      // A name wins over a type; a type means its first state.
      (found) =>
        ofTeam(found).find((item) => String(item.name).toLowerCase() === state.toLowerCase()) ??
        ofTeam(found).toSorted((a, b) => Number(a.position) - Number(b.position))[0],
      "id name position team { id }",
    );
  for (const [key, field] of [
    ["assignee", "assigneeId"],
    ["delegate", "delegateId"],
  ] as const) {
    const user = given(input[key]);
    if (input[key] === null) fields[field] = null;
    if (user)
      references.add(
        "users",
        "UserFilter",
        userFilter(user),
        `Error: Could not find user "${user}" for ${key}`,
        (found) => (fields[field] = found.id),
        (found) => sole(found, `users for ${key} "${user}"`),
      );
  }
  const project = given(input.project);
  if (input.project === null) fields.projectId = null;
  if (project)
    references.add(
      "projects",
      "ProjectFilter",
      entityFilter(project),
      `Error: Could not find project "${project}"`,
      (found) => (fields.projectId = found.id),
      (found) => sole(found, `projects named "${project}"`),
    );
  const milestone = given(input.milestone);
  if (milestone) {
    const owner = project
      ? entityFilter(project)
      : current?.projectId
        ? { id: { eq: current.projectId } }
        : undefined;
    references.add(
      "projectMilestones",
      "ProjectMilestoneFilter",
      owner && {
        project: owner,
        ...(isUuid(milestone) ? { id: { eq: milestone } } : { name: { eqIgnoreCase: milestone } }),
      },
      `Error: Could not find milestone "${milestone}"`,
      (found) => (fields.projectMilestoneId = found.id),
      (found) => sole(found, `milestones named "${milestone}"`),
    );
  }
  const cycle = given(input.cycle);
  if (input.cycle === null) fields.cycleId = null;
  if (cycle)
    references.add(
      "cycles",
      "CycleFilter",
      {
        team,
        ...(isUuid(cycle)
          ? { id: { eq: cycle } }
          : /^\d+$/u.test(cycle)
            ? { number: { eq: Number(cycle) } }
            : { name: { eqIgnoreCase: cycle } }),
      },
      `Error: Could not find cycle "${cycle}"`,
      (found) => (fields.cycleId = found.id),
      (found) => sole(ofTeam(found), `cycles named "${cycle}"`),
      "id team { id }",
    );
  const parent = given(input.parentId);
  if (input.parentId === null) fields.parentId = null;
  if (parent)
    references.add(
      "issues",
      "IssueFilter",
      issueFilter(parent),
      `Error: Could not find issue "${parent}" for parentId`,
      (found) => (fields.parentId = found.id),
      (found) => sole(found, `issues named "${parent}"`),
    );
}

function addLabelReferences(
  references: References,
  input: InputRecord,
  fields: Row,
  team: Row,
  ofTeam: (found: Row[]) => Row[],
  creating: boolean,
): void {
  for (const [key, field] of [
    ["labels", "labelIds"],
    ["addLabels", creating ? "labelIds" : "addedLabelIds"],
    ["removeLabels", "removedLabelIds"],
  ] as const) {
    if (input[key] === undefined) continue;
    const ids = list(fields[field]);
    fields[field] = ids;
    for (const label of list(input[key]))
      references.add(
        "issueLabels",
        "IssueLabelFilter",
        isUuid(label)
          ? { id: { eq: label } }
          : { name: { eqIgnoreCase: label }, or: [{ team }, { team: { null: true } }] },
        `Error: Could not find label "${label}" for ${key}. Each may not exist, or your current permissions may not allow access to it. No labels are changed while any entry is unresolved`,
        (found) => ids.push(String(found.id)),
        // The team's own label wins over a workspace label of the same name.
        (found) => sole(preferred(ofTeam(found), ownedByTeam), `labels named "${label}"`),
        "id team { id }",
      );
  }
}

const ownedByTeam = (label: Row): boolean => asRecord(label.team) !== undefined;

interface RelationTarget {
  /** The input that named the other issue, such as `blockedBy`. */
  key: string;
  name: string;
  id: string;
}

/** The returned list is filled when the references resolve. */
function addRelationReferences(references: References, input: InputRecord): RelationTarget[] {
  const targets: RelationTarget[] = [];
  for (const key of RELATION_INPUTS) {
    const names = key === "duplicateOf" ? [given(input[key])] : list(input[key]);
    for (const name of names) {
      if (!name) continue;
      references.add(
        "issues",
        "IssueFilter",
        issueFilter(name),
        `Error: Could not find issue "${name}" for ${key}`,
        (found) => targets.push({ key, name, id: String(found.id) }),
        (found) => sole(found, `issues named "${name}"`),
      );
    }
  }
  return targets;
}

/** Turns the input into GraphQL fields and relation targets, looking every name up at once. */
async function resolveInput(
  api: LinearApi,
  input: InputRecord,
  current: Current | undefined,
): Promise<{ fields: Row; relations: RelationTarget[] }> {
  const fields: Row = {};
  for (const key of PLAIN_INPUT) if (input[key] !== undefined) fields[key] = input[key];
  if (typeof input.description === "string") fields.description = unsigned(input.description);

  const teamName = given(input.team);
  const team = teamName ? teamFilter(teamName) : { id: { eq: current?.teamId } };
  // `teamFilter` also matches a team that is merely named like the key; its objects are dropped
  // once the team is chosen, which the first lookup does.
  const ofTeam = (found: Row[]): Row[] =>
    found.filter((item) => {
      const owner = asRecord(item.team);
      return !owner || owner.id === (fields.teamId ?? current?.teamId);
    });
  const references = new References();
  addFieldReferences(references, input, fields, team, ofTeam, current);
  addLabelReferences(references, input, fields, team, ofTeam, !current);
  const relations = addRelationReferences(references, input);
  await references.resolve(api);

  const movesTeam = current && fields.teamId !== undefined && fields.teamId !== current.teamId;
  if (movesTeam && (input.addLabels !== undefined || input.removeLabels !== undefined))
    throw new Refused(
      "Error: `addLabels` and `removeLabels` cannot be combined with a team change.",
    );
  return { fields, relations };
}

/**
 * Applies `patch` to the current description and returns whether that changed Linear. An empty
 * description takes the result as a field instead, since there is nothing to diff against.
 */
async function editDescription(
  { patchDescription, storedDescription }: WriteContext,
  current: Current,
  patch: unknown,
  fields: Row,
): Promise<boolean> {
  // The diff must match what `UpdateIssue` holds, where a mention is a tag and not a link.
  const held = hasMention(current.description) ? await storedDescription(current.id) : undefined;
  const base = held === undefined ? current.description : unsigned(held);
  const next = applyPatch(base, held === undefined ? patch : storedMentions(patch, held));
  if (next === base) return false;
  if (base === "") {
    fields.description = next;
    return false;
  }
  await patchDescription(current.id, v4aDiff(base, next));
  return true;
}

function linkSteps(api: LinearApi, issueId: string, links: unknown): Step[] {
  return (asArrayOfUnknown(links) ?? []).map((link) => {
    const { url, title } = row(link);
    return {
      what: `link ${String(url)}`,
      run: () =>
        mutate(api, "attachmentLinkURL", {
          issueId: ["String!", issueId],
          url: ["String!", url],
          title: ["String", title],
        }),
    };
  });
}

function failureText(error: unknown): string {
  const own = ownRefusal(error);
  if (own !== undefined) return own;
  if (error instanceof Declined) return error.message;
  if (error instanceof WriteFailed) return error.failure.error.message;
  return resourceOperationFailure("OPERATION", error).message;
}

/**
 * Runs the steps in order. When one fails after something was saved, the failure is returned
 * with the steps left over, so the caller does not repeat the whole save.
 */
async function runSteps(
  steps: Step[],
  alreadySaved: boolean,
): Promise<{ saved: boolean; failure?: string }> {
  let saved = alreadySaved;
  for (const [at, step] of steps.entries()) {
    try {
      await step.run();
      saved = true;
    } catch (error) {
      if (!saved) throw error;
      const missing = steps.slice(at).map((rest) => rest.what);
      return {
        saved,
        failure: `(${failureText(error)}). Not saved or unconfirmed: ${missing.join("; ")}.`,
      };
    }
  }
  return { saved };
}

const saveIssue: WriteHandler = async (context, input) => {
  const { api } = context;
  if (!accepts(input, SAVE_ISSUE_KEYS)) return undefined;
  checkSaveInput(input);
  const id = given(input.id);
  const current = id ? await currentIssue(api, id, input) : undefined;
  const { fields, relations } = await resolveInput(api, input, current);
  await addReleaseReferences(api, input, fields, !current);
  if (!current && given(input.template)) await templateInput(api, input, fields);

  // The description edit goes first: when it no longer matches, nothing else is written either.
  const patched =
    current && input.patch !== undefined
      ? await editDescription(context, current, input.patch, fields)
      : false;
  let reply = current ? undefined : await create(api, "issue", REPLY, fields);
  const issueId = current?.id ?? String(reply?.id);
  const identifier = current?.identifier ?? String(reply?.identifier);

  const updatesFields = current !== undefined && Object.keys(fields).length > 0;
  const update: Step = {
    what: `the fields ${Object.keys(fields).join(", ")}`,
    run: async () => {
      const result = await mutate(
        api,
        "issueUpdate",
        { id: ["String!", issueId], input: ["IssueUpdateInput!", fields] },
        `issue { ${REPLY} }`,
      );
      reply = row(result.issue);
    },
  };
  const further = [
    ...relationChanges(api, issueId, current, input, relations),
    ...linkSteps(api, issueId, input.links),
  ];
  const { saved, failure } = await runSteps(
    updatesFields ? [update, ...further] : further,
    patched || !current,
  );
  if (failure)
    return {
      ...(reply ? detailedIssue(reply) : { id: identifier, uuid: issueId }),
      incomplete: `Issue ${identifier} was ${current ? "changed" : "created"}, but not everything was saved ${failure} ${current ? "Read the issue before changing it again." : "Do not create it again; update this issue."}`,
    };

  // Relations, links and the description edit are not in the payload of an earlier mutation.
  if (reply && !patched && !further.length) return detailedIssue(reply);
  try {
    const data = await api.read(`query LinearSaved($id: String!) { issue(id: $id) { ${REPLY} } }`, {
      id: issueId,
    });
    return detailedIssue(row(data.issue));
  } catch (error) {
    if (!saved) throw error;
    // A create needs its reply: without the address the caller creates the issue again.
    return {
      ...(reply ? detailedIssue(reply) : { id: identifier, uuid: issueId }),
      incomplete: `Issue ${identifier} was saved, but reading it back failed. Do not repeat the save.`,
    };
  }
};

function relationChanges(
  api: LinearApi,
  issueId: string,
  current: Current | undefined,
  input: InputRecord,
  relations: RelationTarget[],
): Step[] {
  const existing = current?.relations ?? [];
  const steps: Step[] = [];
  const remove = (what: string, found: Relation[]) => {
    for (const relation of found)
      steps.push({
        what,
        run: () => mutate(api, "issueRelationDelete", { id: ["String!", relation.id] }),
      });
  };
  const add = (what: string, type: string, from: string, to: string) =>
    steps.push({
      what,
      run: () => create(api, "issueRelation", "id", { type, issueId: from, relatedIssueId: to }),
    });
  // An issue is a duplicate of at most one issue: a new target, or null, drops the old one.
  if (input.duplicateOf !== undefined) {
    const kept = relations.find((relation) => relation.key === "duplicateOf")?.id;
    remove(
      "removal of the previous duplicateOf",
      existing.filter((relation) => relation.kind === "duplicateOf" && relation.other.id !== kept),
    );
  }
  for (const { key, name, id } of relations) {
    const removal = key.startsWith("remove");
    const kind = removal ? `${key.charAt(6).toLowerCase()}${key.slice(7)}` : key;
    const matching = existing.filter(
      (relation) => relation.kind === kind && relation.other.id === id,
    );
    if (removal) remove(`${key} ${name}`, matching);
    else if (!matching.length) {
      if (kind === "blocks") add(`blocks ${name}`, "blocks", issueId, id);
      else if (kind === "blockedBy") add(`blockedBy ${name}`, "blocks", id, issueId);
      else if (kind === "relatedTo") add(`relatedTo ${name}`, "related", issueId, id);
      else add(`duplicateOf ${name}`, "duplicate", issueId, id);
    }
  }
  return steps;
}

const saveComment: WriteHandler = async ({ api }, input) => {
  const { id, issueId, parentId, body } = input;
  const known = ["id", "issueId", "parentId", "body", ...COMMENT_PARENTS, "statusUpdateType"];
  if (!accepts(input, known) || !given(body)) return undefined;
  const text = unsigned(String(body));
  if (given(id)) {
    const result = await mutate(
      api,
      "commentUpdate",
      { id: ["String!", id], input: ["CommentUpdateInput!", { body: text }] },
      `comment { ${COMMENT_FIELDS} }`,
    );
    return commentReply(row(result.comment));
  }
  const target = given(issueId);
  let on: Row;
  if (target) {
    if (COMMENT_PARENTS.some((key) => input[key] !== undefined)) return undefined;
    try {
      const data = await api.read("query LinearCommented($id: String!) { issue(id: $id) { id } }", {
        id: target,
      });
      on = { issueId: row(data.issue).id };
    } catch (error) {
      if (!(error instanceof MissingEntity)) throw error;
      throw new Refused(`Error: Could not find issue "${target}"`);
    }
  } else {
    let parent: Awaited<ReturnType<typeof commentParent>>;
    try {
      parent = await commentParent(api, input);
    } catch (error) {
      if (!(error instanceof LinearMissingEntity)) throw error;
      const key = COMMENT_PARENTS.find((key) => input[key] !== undefined) ?? "parent";
      throw new Refused(`Error: Could not find the object named by ${key} "${String(input[key])}"`);
    }
    if (!parent) return undefined;
    on = parent.create;
  }
  return commentReply(
    await create(api, "comment", COMMENT_FIELDS, {
      ...on,
      body: text,
      ...(given(parentId) ? { parentId } : {}),
    }),
  );
};

async function labelInput(api: LinearApi, input: InputRecord): Promise<Row> {
  const fields: Row = {};
  for (const key of ["name", "description", "color", "isGroup"])
    if (input[key] !== undefined) fields[key] = input[key];
  const parent = given(input.parent);
  if (input.parent === null) fields.parentId = null;
  if (parent) {
    const teamId = given(input.teamId);
    const references = new References();
    references.add(
      "issueLabels",
      "IssueLabelFilter",
      isUuid(parent)
        ? { id: { eq: parent } }
        : {
            name: { eqIgnoreCase: parent },
            ...(teamId ? { or: [{ team: { id: { eq: teamId } } }, { team: { null: true } }] } : {}),
          },
      `Error: Could not find label "${parent}"`,
      (found) => (fields.parentId = found.id),
      // Within a named team, its own group wins over a workspace group of the same name.
      (found) => sole(teamId ? preferred(found, ownedByTeam) : found, `labels named "${parent}"`),
      "id team { id }",
    );
    await references.resolve(api);
  }
  return fields;
}

const createLabel: WriteHandler = async ({ api }, input) => {
  if (!accepts(input, ["name", "description", "color", "teamId", "parent", "isGroup"]))
    return undefined;
  const fields = await labelInput(api, input);
  if (given(input.teamId)) fields.teamId = input.teamId;
  return labelReply(await create(api, "issueLabel", LABEL_FIELDS, fields));
};

/** The old operation also took a label's name; a write needs exactly one match. */
async function labelId(api: LinearApi, label: string, teamId: string | undefined): Promise<string> {
  if (isUuid(label)) return label;
  let id = "";
  const references = new References();
  references.add(
    "issueLabels",
    "IssueLabelFilter",
    { name: { eqIgnoreCase: label }, ...(teamId ? { team: { id: { eq: teamId } } } : {}) },
    `Error: Could not find exactly one label "${label}". Pass its ID`,
    (found) => (id = String(found.id)),
    (found) => (found.length === 1 ? found[0] : undefined),
  );
  await references.resolve(api);
  return id;
}

const saveLabel: WriteHandler = async (context, input) => {
  const label = given(input.id);
  if (!label) return createLabel(context, input);
  if (!accepts(input, ["id", "teamId", "name", "description", "color", "parent", "isGroup"]))
    return undefined;
  const id = await labelId(context.api, label, given(input.teamId));
  const fields = await labelInput(context.api, input);
  const result = await mutate(
    context.api,
    "issueLabelUpdate",
    { id: ["String!", id], input: ["IssueLabelUpdateInput!", fields] },
    `issueLabel { ${LABEL_FIELDS} }`,
  );
  return labelReply(row(result.issueLabel));
};

/** Old operations whose whole input is one object id. */
export function byId(mutation: string): WriteHandler {
  return async ({ api }, input) => {
    const id = given(input.id);
    if (!accepts(input, ["id"]) || !id) return undefined;
    await mutate(api, mutation, { id: ["String!", id] });
    return { success: true, id };
  };
}

function sharing(mutation: "issueShare" | "issueUnshare"): WriteHandler {
  return async ({ api }, input) => {
    const issue = given(input.issue);
    const user = given(input.user);
    if (!accepts(input, ["issue", "user"]) || !issue || !user) return undefined;
    const references = new References();
    let issueId = "";
    let userId = "";
    references.add(
      "issues",
      "IssueFilter",
      issueFilter(issue),
      `Error: Could not find issue "${issue}"`,
      (found) => (issueId = String(found.id)),
      (found) => sole(found, `issues named "${issue}"`),
    );
    references.add(
      "users",
      "UserFilter",
      userFilter(user),
      `Error: Could not find user "${user}"`,
      (found) => (userId = String(found.id)),
      (found) => sole(found, `users named "${user}"`),
    );
    await references.resolve(api);
    await mutate(api, mutation, { id: ["String!", issueId], userId: ["String!", userId] });
    return { success: true, id: issueId };
  };
}

export const WRITES: Readonly<Record<string, WriteHandler | undefined>> = {
  save_issue: saveIssue,
  save_comment: saveComment,
};

/** Calls whose effect could not be proven without changing real objects. */
export const UNPROVEN_WRITES: Record<string, (input: InputRecord) => boolean> = {
  save_issue: (input) =>
    ["template", "setReleases", "addReleases", "removeReleases"].some(
      (key) => input[key] !== undefined,
    ),
  // Comments elsewhere than on an issue; an existing comment is edited the same way anywhere.
  save_comment: (input) => input.id === undefined && input.issueId === undefined,
};

/** Writes that cannot be tried out safely: used only when the old operation is gone. */
export const LAST_RESORT_WRITES: Readonly<Record<string, WriteHandler | undefined>> = {
  create_issue_label: createLabel,
  save_issue_label: saveLabel,
  retire_issue_label: byId("issueLabelRetire"),
  restore_issue_label: byId("issueLabelRestore"),
  delete_comment: byId("commentDelete"),
  share_issue: sharing("issueShare"),
  unshare_issue: sharing("issueUnshare"),
};
