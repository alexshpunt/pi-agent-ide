// Projects, milestones and project labels.
import { asArrayOfUnknown, asRecord, type InputRecord } from "#axi/types.ts";
import { applyPatch } from "#axi/api/patch.ts";
import {
  accepts,
  byIdOrName,
  entityFilter,
  isUuid,
  LABEL_FIELDS,
  labelReply,
  same,
  teamFilter,
  text,
  userFilter,
  type ReadHandler,
} from "#axi/api/reads.ts";
import type { Kind } from "#axi/api/registry.ts";
import { allNodes, nodes, page, PAGE_INFO, row, type Row } from "#axi/api/shapes.ts";
import { MissingEntity, type LinearApi } from "#axi/api/transport.ts";
import {
  create,
  given,
  keyIs,
  list,
  mutate,
  preferred,
  Refused,
  sole,
  type WriteHandler,
} from "#axi/api/writes.ts";

const LIMIT = 250;

const PROJECT_FIELDS =
  "id identifier icon color name description content url trashed createdAt updatedAt startedAt completedAt canceledAt startDate startDateResolution targetDate targetDateResolution priority priorityLabel lead { id name } leadTeam { id name key } status { id name type }";

const MILESTONE_FIELDS = "id name description targetDate progress sortOrder";

/** The lists of a project and what is selected of each entry. */
const PROJECT_LISTS = {
  teams: "id name key",
  labels: "id name",
  initiatives: "id name",
  members: "id name",
  projectMilestones: MILESTONE_FIELDS,
  documents: "id title icon color url createdAt updatedAt",
  externalLinks: "id label url createdAt",
  attachments: "id title url createdAt",
} as const;

type ProjectList = keyof typeof PROJECT_LISTS;

const RESOURCE_LISTS: readonly ProjectList[] = ["documents", "externalLinks", "attachments"];

const listSelection = (name: ProjectList, first: number, after = ""): string =>
  `${name}(first: ${first}${after}) { nodes { ${PROJECT_LISTS[name]} } ${PAGE_INFO} }`;

/** Small first pages keep a page of projects inside Linear's complexity limit. */
const FIRST_PAGE: Record<ProjectList, [many: number, one: number]> = {
  teams: [10, 50],
  labels: [10, 50],
  initiatives: [5, 50],
  members: [10, 50],
  projectMilestones: [20, 100],
  documents: [20, 100],
  externalLinks: [20, 100],
  attachments: [20, 100],
};

const BASE_LISTS: readonly ProjectList[] = ["teams", "labels", "initiatives"];

const projectSelection = (lists: readonly ProjectList[], one: boolean): string =>
  [PROJECT_FIELDS, ...lists.map((name) => listSelection(name, FIRST_PAGE[name][one ? 1 : 0]))].join(
    " ",
  );

/** Reads what the first page of each list left out: a reader takes a list as complete. */
async function readLists(
  api: LinearApi,
  project: Row,
  lists: readonly ProjectList[],
): Promise<void> {
  for (const name of lists) {
    const all = await allNodes(project[name], async (after) => {
      const data = await api.read(
        `query LinearProjectMore($id: String!, $after: String) { project(id: $id) { ${listSelection(name, LIMIT, ", after: $after")} } }`,
        { id: project.id, after },
      );
      return row(data.project)[name];
    });
    project[name] = { nodes: all };
  }
}

const bySortOrder = (milestones: Row[]): Row[] =>
  milestones.sort((left, right) => Number(left.sortOrder) - Number(right.sortOrder));

/** A milestone as the milestone operations return it. */
export function milestoneReply(milestone: Row): Row {
  return {
    id: milestone.id,
    name: milestone.name,
    ...(milestone.description ? { description: milestone.description } : {}),
    ...(milestone.targetDate ? { targetDate: milestone.targetDate } : {}),
    progress: milestone.progress,
    sortOrder: milestone.sortOrder,
  };
}

/** A milestone inside a project reply, where progress is a rounded percentage. */
const projectMilestone = (milestone: Row): Row => ({
  id: milestone.id,
  name: milestone.name,
  description: milestone.description ?? null,
  targetDate: milestone.targetDate ?? null,
  progress: `${Math.round(Number(milestone.progress))}%`,
});

const reference = (value: unknown, fields: readonly string[]): Row => {
  const found = asRecord(value);
  return found ? Object.fromEntries(fields.map((field) => [field, found[field]])) : {};
};

/** The old project reply; `resourceCount` and the optional lists only where selected. */
export function projectReply(project: Row): Row {
  return {
    id: project.identifier,
    uuid: project.id,
    icon: project.icon ?? null,
    color: project.color,
    name: project.name,
    summary: project.description ?? "",
    description: project.content ?? "",
    url: project.url,
    ...(project.trashed === true ? { trashed: true } : {}),
    ...(project.resourceCount === undefined ? {} : { resourceCount: project.resourceCount }),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    startedAt: project.startedAt ?? null,
    completedAt: project.completedAt ?? null,
    canceledAt: project.canceledAt ?? null,
    startDate: project.startDate ?? null,
    startDateResolution: project.startDateResolution ?? null,
    targetDate: project.targetDate ?? null,
    targetDateResolution: project.targetDateResolution ?? null,
    priority: { value: project.priority, name: project.priorityLabel },
    labels: nodes(project.labels),
    initiatives: nodes(project.initiatives),
    lead: reference(project.lead, ["id", "name"]),
    leadTeam: reference(project.leadTeam, ["id", "name", "key"]),
    status: project.status,
    teams: nodes(project.teams),
    ...(project.members ? { members: nodes(project.members) } : {}),
    ...(project.projectMilestones
      ? { milestones: bySortOrder(nodes(project.projectMilestones)).map(projectMilestone) }
      : {}),
  };
}

/** Documents, links and attachments, in the order of the old reply. */
function resourcesOf(project: Row): Row[] {
  const typed = (type: string, value: unknown) =>
    nodes(value).map((item): Row => ({ type, ...item }));
  return [
    ...typed("document", project.documents),
    ...typed("link", project.externalLinks),
    ...typed("attachment", project.attachments),
  ];
}

const getProject: ReadHandler = async (api, input) => {
  const known = [
    "query",
    "includeMilestones",
    "includeMembers",
    "includeResources",
    "includeCustomerNeeds",
    "customerNeedsLimit",
    "customerNeedsCursor",
  ];
  const query = text(input.query);
  if (!accepts(input, known) || !query) return undefined;
  const lists: ProjectList[] = [
    ...BASE_LISTS,
    ...(input.includeMembers === true ? ["members" as const] : []),
    ...(input.includeMilestones === true ? ["projectMilestones" as const] : []),
    ...(input.includeResources === true ? RESOURCE_LISTS : []),
  ];
  const needs = input.includeCustomerNeeds === true;
  const needsLimit = typeof input.customerNeedsLimit === "number" ? input.customerNeedsLimit : 10;
  const needsSelection = needs
    ? `needs(first: $needs, after: $needsAfter) { nodes { id body priority createdAt customer { id name } } ${PAGE_INFO} }`
    : "";
  const data = await api.read(
    `query LinearProject($filter: ProjectFilter${needs ? ", $needs: Int!, $needsAfter: String" : ""}) {
      projects(filter: $filter, first: 1, includeArchived: true) {
        nodes { ${projectSelection(lists, true)} resourceCount ${needsSelection} }
      }
    }`,
    {
      filter: entityFilter(query),
      ...(needs
        ? {
            needs: Math.min(Math.max(needsLimit, 1), 50),
            needsAfter: input.customerNeedsCursor,
          }
        : {}),
    },
  );
  const project = nodes(data.projects).at(0);
  if (!project) throw new MissingEntity("Could not find referenced Project.");
  await readLists(api, project, lists);
  const info = needs ? row(row(project.needs).pageInfo) : undefined;
  return {
    ...projectReply(project),
    ...(input.includeResources === true ? { resources: resourcesOf(project) } : {}),
    ...(info
      ? {
          customerNeeds: nodes(project.needs),
          customerNeedsPageInfo: {
            hasNextPage: info.hasNextPage === true,
            endCursor: info.hasNextPage === true ? info.endCursor : null,
          },
        }
      : {}),
  };
};

const LIST_DESCRIPTION_LIMIT = 500;
const TRUNCATED = "… (truncated, use `get_project` for full description)";

const PROJECT_FILTERS: Record<string, (value: string, input: InputRecord) => Row> = {
  query: (value) => ({ name: { containsIgnoreCase: value } }),
  state: (value) => ({
    status: isUuid(value)
      ? { id: { eq: value } }
      : { or: [{ type: { eqIgnoreCase: value } }, { name: same(value) }] },
  }),
  initiative: (value) => ({ initiatives: { some: entityFilter(value) } }),
  // As in the old operation, a team given by id includes its sub-teams.
  team: (value, input) => ({
    accessibleTeams: {
      some:
        isUuid(value) || input.includeSubTeams === true
          ? { or: [teamFilter(value), { ancestors: { some: teamFilter(value) } }] }
          : teamFilter(value),
    },
  }),
  member: (value) => ({ members: { some: userFilter(value) } }),
  label: (value) => ({ labels: { some: byIdOrName(value) } }),
  createdAt: (value) => ({ createdAt: { gt: value } }),
  updatedAt: (value) => ({ updatedAt: { gt: value } }),
};

/** Reply fields that need a list, and the fields only selected when asked for. */
const FIELD_LISTS: Record<string, ProjectList> = {
  members: "members",
  milestones: "projectMilestones",
};
const EXTRA_FIELDS = ["trashed", "sortOrder"];
const PROJECT_REPLY_FIELDS = new Set([
  "id",
  "uuid",
  "name",
  "summary",
  "description",
  "url",
  "createdAt",
  "updatedAt",
  "startedAt",
  "completedAt",
  "canceledAt",
  "startDate",
  "startDateResolution",
  "targetDate",
  "targetDateResolution",
  "priority",
  "labels",
  "initiatives",
  "lead",
  "leadTeam",
  "status",
  "teams",
  "members",
  "milestones",
  ...EXTRA_FIELDS,
]);

/** The requested fields, undefined for the default reply, or null when one cannot be served. */
function requestedFields(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  const fields = asArrayOfUnknown(value);
  if (!fields) return null;
  if (!fields.length) return undefined;
  return fields.every(
    (field): field is string => typeof field === "string" && PROJECT_REPLY_FIELDS.has(field),
  )
    ? fields
    : null;
}

/** Exactly the requested fields, null when unset, then `id`. */
function pickedProject(project: Row, reply: Row, fields: readonly string[]): Row {
  const picked: Row = {};
  for (const field of fields) {
    if (field === "id") continue;
    if (EXTRA_FIELDS.includes(field)) picked[field] = project[field] ?? null;
    else if (field === "lead" || field === "leadTeam")
      picked[field] = project[field] ? reply[field] : null;
    else picked[field] = reply[field] ?? null;
  }
  return { ...picked, id: reply.id };
}

const listProjects: ReadHandler = async (api, input) => {
  const {
    limit,
    cursor,
    orderBy,
    includeArchived,
    includeSubTeams,
    includeMilestones,
    includeMembers,
    fields: rawFields,
    ...filters
  } = input;
  const fields = requestedFields(rawFields);
  if (fields === null) return undefined;
  const and: Row[] = [];
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined) continue;
    const given = text(value);
    const filter = given === undefined ? undefined : PROJECT_FILTERS[key];
    if (!filter || given === undefined) return undefined;
    and.push(filter(given, { includeSubTeams }));
  }
  const extra = (fields ?? []).flatMap((field) => FIELD_LISTS[field] ?? []);
  const lists = [
    ...new Set<ProjectList>([
      ...BASE_LISTS,
      ...(includeMembers === true ? ["members" as const] : []),
      ...(includeMilestones === true ? ["projectMilestones" as const] : []),
      ...extra,
    ]),
  ];
  // The default selection has every other field.
  const sortOrder = fields?.includes("sortOrder") ? "sortOrder" : "";
  const data = await api.read(
    `query LinearProjects($filter: ProjectFilter, $first: Int!, $after: String, $orderBy: PaginationOrderBy, $includeArchived: Boolean) {
      projects(filter: $filter, first: $first, after: $after, orderBy: $orderBy, includeArchived: $includeArchived) {
        nodes { ${projectSelection(lists, false)} ${sortOrder} } ${PAGE_INFO}
      }
    }`,
    {
      filter: and.length ? { and } : undefined,
      first: Math.min(typeof limit === "number" && limit > 0 ? limit : 50, 50),
      after: cursor,
      orderBy: orderBy ?? "updatedAt",
      includeArchived: includeArchived === true,
    },
  );
  const projects: Row[] = [];
  for (const project of nodes(data.projects)) {
    await readLists(api, project, lists);
    const reply = projectReply(project);
    const description = String(reply.description);
    if (description.length > LIST_DESCRIPTION_LIMIT)
      reply.description =
        description.slice(0, LIST_DESCRIPTION_LIMIT - TRUNCATED.length) + TRUNCATED;
    projects.push(fields ? pickedProject(project, reply, fields) : reply);
  }
  return page(data.projects, "projects", projects);
};

/** A project with all its milestones, in one request unless there are many. */
async function milestonesOf(
  api: LinearApi,
  project: string,
  pick: (found: Row[]) => Row | undefined = (found) => found.at(0),
): Promise<{ id: string; milestones: Row[] }> {
  const data = await api.read(
    `query LinearMilestones($filter: ProjectFilter) {
      projects(filter: $filter, first: 2, includeArchived: true) {
        nodes { id ${listSelection("projectMilestones", LIMIT)} }
      }
    }`,
    { filter: entityFilter(project) },
  );
  const found = pick(nodes(data.projects));
  if (!found) throw new MissingEntity(`Could not find referenced Project "${project}".`);
  await readLists(api, found, ["projectMilestones"]);
  return { id: String(found.id), milestones: bySortOrder(nodes(found.projectMilestones)) };
}

/** The milestone of that id, else every one of that name. */
function milestonesNamed(milestones: Row[], query: string): Row[] {
  const byId = milestones.filter((milestone) => milestone.id === query);
  if (byId.length) return byId;
  return milestones.filter(
    (milestone) => String(milestone.name).toLowerCase() === query.toLowerCase(),
  );
}

const listMilestones: ReadHandler = async (api, input) => {
  const project = text(input.project);
  if (!accepts(input, ["project"]) || !project) return undefined;
  const { milestones } = await milestonesOf(api, project);
  return { milestones: milestones.map(milestoneReply) };
};

const getMilestone: ReadHandler = async (api, input) => {
  const project = text(input.project);
  const query = text(input.query);
  if (!accepts(input, ["project", "query"]) || !project || !query) return undefined;
  const { milestones } = await milestonesOf(api, project);
  const found = milestonesNamed(milestones, query).at(0);
  if (!found) throw new MissingEntity("Could not find referenced ProjectMilestone.");
  return milestoneReply(found);
};

const saveMilestone: WriteHandler = async ({ api }, input) => {
  const project = given(input.project);
  if (!accepts(input, ["project", "id", "name", "description", "targetDate"]) || !project)
    return undefined;
  const { id: projectId, milestones } = await milestonesOf(api, project, (found) =>
    sole(found, `projects named "${project}"`),
  );
  const fields = Object.fromEntries(
    Object.entries({
      name: input.name,
      description: input.description,
      targetDate: input.targetDate,
    }).filter(([, value]) => value !== undefined),
  );
  const named = given(input.id);
  if (!named) {
    if (!given(input.name)) throw new Refused("Error: `name` is required to create a milestone.");
    return milestoneReply(
      await create(api, "projectMilestone", MILESTONE_FIELDS, { projectId, ...fields }),
    );
  }
  const current = sole(milestonesNamed(milestones, named), `milestones named "${named}"`);
  if (!current) throw new Refused(`Error: Could not find milestone "${named}"`);
  const result = await mutate(
    api,
    "projectMilestoneUpdate",
    { id: ["String!", current.id], input: ["ProjectMilestoneUpdateInput!", fields] },
    `projectMilestone { ${MILESTONE_FIELDS} }`,
  );
  return milestoneReply(row(result.projectMilestone));
};

const PROJECT_LABEL_FIELDS = `${LABEL_FIELDS} isGroup`;

const projectLabelReply = (label: Row): Row => ({
  ...labelReply(label),
  ...(label.isGroup === true ? { isGroup: true } : {}),
});

const listProjectLabels: ReadHandler = async (api, input) => {
  const known = ["team", "name", "cursor", "limit", "orderBy", "includeArchived", "includeGroups"];
  if (!accepts(input, known)) return undefined;
  const team = text(input.team);
  const name = text(input.name);
  const limit = typeof input.limit === "number" && input.limit > 0 ? input.limit : 50;
  // Without a team only workspace labels are listed; a team adds its own.
  const workspace = { team: { null: true } };
  const data = await api.read(
    `query LinearProjectLabels($filter: ProjectLabelFilter, $first: Int!, $after: String, $orderBy: PaginationOrderBy, $includeArchived: Boolean) {
      projectLabels(filter: $filter, first: $first, after: $after, orderBy: $orderBy, includeArchived: $includeArchived) { nodes { ${PROJECT_LABEL_FIELDS} } ${PAGE_INFO} }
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
  return page(data.projectLabels, "labels", nodes(data.projectLabels).map(projectLabelReply));
};

/** The id of the one entry of `root` that matches, looked up before anything is written. */
export async function idOf(
  api: LinearApi,
  root: "projects" | "projectLabels" | "teams" | "users" | "initiatives",
  filterType: string,
  filter: Row,
  missing: string,
  value: string,
): Promise<string> {
  const data = await api.read(
    `query LinearFind($filter: ${filterType}) { ${root}(filter: $filter, first: 2) { nodes { id } } }`,
    { filter },
  );
  const found = sole(nodes(data[root]), `${root} named "${value}"`);
  if (!found) throw new Refused(`Error: ${missing}`);
  return String(found.id);
}

/** The one team of that id, key or name; a key wins over another team's name. */
async function teamId(api: LinearApi, value: string): Promise<string> {
  const data = await api.read(
    "query LinearFindTeam($filter: TeamFilter) { teams(filter: $filter, first: 10) { nodes { id key } } }",
    { filter: teamFilter(value) },
  );
  const found = sole(preferred(nodes(data.teams), keyIs(value)), `teams named "${value}"`);
  if (!found) throw new Refused(`Error: Could not find "${value}"`);
  return String(found.id);
}

async function idsOf(
  api: LinearApi,
  root: "projectLabels" | "initiatives",
  filterType: string,
  values: readonly string[],
  filter: (value: string) => Row,
): Promise<string[]> {
  const ids: string[] = [];
  for (const value of values)
    ids.push(await idOf(api, root, filterType, filter(value), `Could not find "${value}"`, value));
  return ids;
}

const labelId = (api: LinearApi, value: string, teamId?: string): Promise<string> =>
  isUuid(value)
    ? Promise.resolve(value)
    : idOf(
        api,
        "projectLabels",
        "ProjectLabelFilter",
        { ...byIdOrName(value), ...(teamId ? { team: { id: { eq: teamId } } } : {}) },
        `Could not find label "${value}"`,
        value,
      );

const saveProjectLabel: WriteHandler = async ({ api }, input) => {
  const known = ["id", "name", "description", "color", "teamId", "parent", "isGroup", "groupType"];
  if (!accepts(input, known)) return undefined;
  const fields: Row = {};
  for (const key of ["name", "description", "color", "isGroup", "groupType"])
    if (input[key] !== undefined) fields[key] = input[key];
  const parent = given(input.parent);
  if (input.parent === null) fields.parentId = null;
  else if (parent) fields.parentId = await labelId(api, parent);
  const named = given(input.id);
  if (!named) {
    if (!given(input.name)) throw new Refused("Error: `name` is required to create a label.");
    return projectLabelReply(
      await create(api, "projectLabel", PROJECT_LABEL_FIELDS, {
        ...fields,
        ...(given(input.teamId) ? { teamId: input.teamId } : {}),
      }),
    );
  }
  const result = await mutate(
    api,
    "projectLabelUpdate",
    {
      id: ["String!", await labelId(api, named, given(input.teamId))],
      input: ["ProjectLabelUpdateInput!", fields],
    },
    `projectLabel { ${PROJECT_LABEL_FIELDS} }`,
  );
  return projectLabelReply(row(result.projectLabel));
};

const changeProjectLabel =
  (mutation: "projectLabelRetire" | "projectLabelRestore"): WriteHandler =>
  async ({ api }, input) => {
    const id = given(input.id);
    if (!accepts(input, ["id"]) || !id) return undefined;
    const result = await mutate(
      api,
      mutation,
      { id: ["String!", id] },
      `projectLabel { ${PROJECT_LABEL_FIELDS} }`,
    );
    return projectLabelReply(row(result.projectLabel));
  };

/** `leadTeam` has no field in the public input, so a save that sets it stays on the old path. */
const SAVE_PROJECT_KEYS = [
  "id",
  "name",
  "template",
  "icon",
  "color",
  "summary",
  "description",
  "patch",
  "state",
  "startDate",
  "startDateResolution",
  "targetDate",
  "targetDateResolution",
  "priority",
  "addTeams",
  "removeTeams",
  "setTeams",
  "labels",
  "lead",
  "addInitiatives",
  "removeInitiatives",
  "setInitiatives",
  "links",
];

const PLAIN_PROJECT_INPUT = [
  "name",
  "icon",
  "color",
  "startDate",
  "startDateResolution",
  "targetDate",
  "targetDateResolution",
  "priority",
];

async function statusId(api: LinearApi, state: string): Promise<string> {
  const data = await api.read(
    "query LinearProjectStatuses { projectStatuses(first: 50) { nodes { id name type } } }",
  );
  const statuses = nodes(data.projectStatuses);
  const wanted = state.toLowerCase();
  const found =
    statuses.find((status) => status.id === state) ??
    statuses.find((status) => String(status.name).toLowerCase() === wanted) ??
    statuses.find((status) => status.type === wanted);
  if (!found) throw new Refused(`Error: Could not find project status "${state}"`);
  return String(found.id);
}

async function templateId(api: LinearApi, template: string): Promise<string> {
  if (isUuid(template)) return template;
  const data = await api.read("query LinearProjectTemplates { templates { id name type } }");
  const named = (asArrayOfUnknown(data.templates) ?? [])
    .map(row)
    .filter(
      (item) =>
        item.type === "project" && String(item.name).toLowerCase() === template.toLowerCase(),
    );
  const found = sole(named, `project templates named "${template}"`);
  if (!found) throw new Refused(`Error: Could not find project template "${template}"`);
  return String(found.id);
}

interface CurrentProject {
  id: string;
  content: string;
  teams: string[];
  initiatives: Array<{ link: string; initiative: string }>;
}

async function currentProject(
  api: LinearApi,
  value: string,
  input: InputRecord,
): Promise<CurrentProject> {
  const links = [input.addInitiatives, input.removeInitiatives, input.setInitiatives].some(
    (value) => value !== undefined,
  );
  const data = await api.read(
    `query LinearProjectCurrent($filter: ProjectFilter) {
      projects(filter: $filter, first: 2, includeArchived: true) {
        nodes { id content ${listSelection("teams", 50)}${links ? ` initiativeToProjects(first: 50) { nodes { id initiative { id } } ${PAGE_INFO} }` : ""} }
      }
    }`,
    { filter: entityFilter(value) },
  );
  const found = sole(nodes(data.projects), `projects named "${value}"`);
  if (!found) throw new Refused(`Error: Could not find project "${value}"`);
  await readLists(api, found, ["teams"]);
  const joined = links
    ? await allNodes(found.initiativeToProjects, async (after) => {
        const next = await api.read(
          `query LinearProjectInitiatives($id: String!, $after: String) { project(id: $id) { initiativeToProjects(first: 250, after: $after) { nodes { id initiative { id } } ${PAGE_INFO} } } }`,
          { id: found.id, after },
        );
        return row(next.project).initiativeToProjects;
      })
    : [];
  return {
    id: String(found.id),
    content: typeof found.content === "string" ? found.content : "",
    teams: nodes(found.teams).map((team) => String(team.id)),
    initiatives: joined.map((item) => ({
      link: String(item.id),
      initiative: String(row(item.initiative).id),
    })),
  };
}

/** The team ids after the change, or undefined when the save does not change them. */
async function teamIds(
  api: LinearApi,
  input: InputRecord,
  current: CurrentProject | undefined,
): Promise<string[] | undefined> {
  const { setTeams, addTeams, removeTeams } = input;
  if (setTeams !== undefined && (addTeams !== undefined || removeTeams !== undefined))
    throw new Refused("Error: `setTeams` cannot be combined with `addTeams` or `removeTeams`.");
  const resolve = async (values: unknown) => {
    const ids: string[] = [];
    for (const value of list(values)) ids.push(await teamId(api, value));
    return ids;
  };
  if (setTeams !== undefined) return resolve(setTeams);
  if (addTeams === undefined && removeTeams === undefined) return undefined;
  const added = await resolve(addTeams);
  const removed = new Set(await resolve(removeTeams));
  return [...new Set([...(current?.teams ?? []), ...added])].filter((id) => !removed.has(id));
}

async function projectFields(
  api: LinearApi,
  input: InputRecord,
  current: CurrentProject | undefined,
): Promise<Row> {
  const fields: Row = {};
  for (const key of PLAIN_PROJECT_INPUT) if (input[key] !== undefined) fields[key] = input[key];
  if (input.summary !== undefined) fields.description = input.summary;
  if (input.description !== undefined && input.patch !== undefined)
    throw new Refused("Error: `description` and `patch` cannot be combined.");
  if (input.description !== undefined) fields.content = input.description;
  // Linear has no patch for a project: the edits are applied to the content as read just before.
  if (input.patch !== undefined) {
    if (!current) throw new Refused("Error: `patch` edits an existing project.");
    fields.content = applyPatch(current.content, input.patch);
  }
  const state = given(input.state);
  if (state) fields.statusId = await statusId(api, state);
  const teams = await teamIds(api, input, current);
  if (teams) fields.teamIds = teams;
  if (input.labels !== undefined)
    fields.labelIds = await Promise.all(list(input.labels).map((label) => labelId(api, label)));
  const lead = given(input.lead);
  if (input.lead === null) fields.leadId = null;
  else if (lead)
    fields.leadId = await idOf(
      api,
      "users",
      "UserFilter",
      userFilter(lead),
      `Could not find user "${lead}"`,
      lead,
    );
  return fields;
}

interface Step {
  what: string;
  run: () => Promise<unknown>;
}

async function initiativeSteps(
  api: LinearApi,
  input: InputRecord,
  current: CurrentProject | undefined,
  projectId: () => string,
): Promise<Step[]> {
  const { setInitiatives, addInitiatives, removeInitiatives } = input;
  if (
    setInitiatives !== undefined &&
    (addInitiatives !== undefined || removeInitiatives !== undefined)
  )
    throw new Refused(
      "Error: `setInitiatives` cannot be combined with `addInitiatives` or `removeInitiatives`.",
    );
  const resolve = (values: unknown) =>
    idsOf(api, "initiatives", "InitiativeFilter", list(values), entityFilter);
  const joined = current?.initiatives ?? [];
  const wanted = setInitiatives === undefined ? undefined : await resolve(setInitiatives);
  const added = wanted ?? (await resolve(addInitiatives));
  const removed = new Set(await resolve(removeInitiatives));
  const drop = joined.filter((item) =>
    wanted ? !wanted.includes(item.initiative) : removed.has(item.initiative),
  );
  return [
    ...added
      .filter((id) => !joined.some((item) => item.initiative === id))
      .map((initiativeId) => ({
        what: `the initiative ${initiativeId}`,
        run: () =>
          mutate(api, "initiativeToProjectCreate", {
            input: ["InitiativeToProjectCreateInput!", { initiativeId, projectId: projectId() }],
          }),
      })),
    ...drop.map((item) => ({
      what: `the removal of the initiative ${item.initiative}`,
      run: () => mutate(api, "initiativeToProjectDelete", { id: ["String!", item.link] }),
    })),
  ];
}

const saveProject: WriteHandler = async ({ api }, input) => {
  if (!accepts(input, SAVE_PROJECT_KEYS)) return undefined;
  const named = given(input.id);
  const current = named ? await currentProject(api, named, input) : undefined;
  const fields = await projectFields(api, input, current);
  if (!current) {
    if (!given(input.name)) throw new Refused("Error: `name` is required to create a project.");
    if (!Array.isArray(fields.teamIds) || !fields.teamIds.length)
      throw new Refused("Error: A project needs a team; pass `addTeams` or `setTeams`.");
    const template = given(input.template);
    if (template) fields.templateId = await templateId(api, template);
  }
  let projectId = current?.id ?? "";
  const further: Step[] = [
    ...(await initiativeSteps(api, input, current, () => projectId)),
    ...(asArrayOfUnknown(input.links) ?? []).map((link) => {
      const { url, title } = row(link);
      return {
        what: `the link ${String(url)}`,
        run: () =>
          mutate(api, "entityExternalLinkCreate", {
            input: ["EntityExternalLinkCreateInput!", { url, label: title, projectId }],
          }),
      };
    }),
  ];
  const selection = `${projectSelection(BASE_LISTS, true)} resourceCount`;
  let saved: Row | undefined;
  if (!current) {
    saved = await create(api, "project", selection, fields);
    projectId = String(saved.id);
  } else if (Object.keys(fields).length) {
    const result = await mutate(
      api,
      "projectUpdate",
      { id: ["String!", projectId], input: ["ProjectUpdateInput!", fields] },
      `project { ${selection} }`,
    );
    saved = row(result.project);
  }
  let done = saved !== undefined;
  let incomplete: string | undefined;
  for (const [at, step] of further.entries()) {
    try {
      await step.run();
      done = true;
    } catch (error) {
      if (!done) throw error;
      const missing = further.slice(at).map((rest) => rest.what);
      incomplete = `Project ${projectId} was ${current ? "changed" : "created"}, but not everything was saved (${error instanceof Error ? error.message : String(error)}). Not saved or unconfirmed: ${missing.join("; ")}. ${current ? "Read the project before changing it again." : "Do not create it again; update this project."}`;
      break;
    }
  }
  if (further.length || !saved) {
    // Links and initiatives are not in the payload of the earlier mutation.
    try {
      const data = await api.read(
        `query LinearProjectSaved($id: String!) { project(id: $id) { ${selection} } }`,
        { id: projectId },
      );
      saved = row(data.project);
    } catch (error) {
      if (!done) throw error;
    }
  }
  if (!saved) return { uuid: projectId, ...(incomplete ? { incomplete } : {}) };
  try {
    await readLists(api, saved, BASE_LISTS);
  } catch {
    incomplete ??= `Project ${projectId} was saved, but its teams, labels and initiatives were not read completely.`;
  }
  return { ...projectReply(saved), ...(incomplete ? { incomplete } : {}) };
};

export const projects: Kind = {
  reads: {
    get_project: getProject,
    list_projects: listProjects,
    list_milestones: listMilestones,
    get_milestone: getMilestone,
  },
  // No project label exists to compare the reply with.
  lastResortReads: { list_project_labels: listProjectLabels },
  lastResortWrites: {
    save_project: saveProject,
    save_milestone: saveMilestone,
    save_project_label: saveProjectLabel,
    retire_project_label: changeProjectLabel("projectLabelRetire"),
    restore_project_label: changeProjectLabel("projectLabelRestore"),
  },
};
