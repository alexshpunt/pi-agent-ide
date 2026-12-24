// Teams, users, cycles and templates.
import { asRecord, type InputRecord } from "#axi/types.ts";
import { accepts, isUuid, teamFilter, text, userReply, type ReadHandler } from "#axi/api/reads.ts";
import type { Kind } from "#axi/api/registry.ts";
import { nodes, page, PAGE_INFO, row, type Row } from "#axi/api/shapes.ts";
import { MissingEntity } from "#axi/api/transport.ts";
import { all, directory, pageSize, PAGING, since, typed } from "#axi/api/kinds/workspace.ts";

const TEAM_FIELDS =
  "id key name displayName icon description visibility createdAt updatedAt parent { id }";

const teamReply = ({ parent, ...team }: Row): Row => ({
  ...team,
  parentId: asRecord(parent)?.id ?? null,
});

const getTeam: ReadHandler = async (api, input) => {
  const query = text(input.query);
  if (!accepts(input, ["query"]) || !query) return undefined;
  const data = await api.read(
    `query LinearTeam($filter: TeamFilter) { teams(filter: $filter, first: 1) { nodes { ${TEAM_FIELDS} } } }`,
    { filter: teamFilter(query) },
  );
  const team = nodes(data.teams).at(0);
  if (!team) throw new MissingEntity("Could not find referenced Team.");
  return teamReply(team);
};

const listTeams: ReadHandler = async (api, input) => {
  const texts = ["query", "parentTeam", "ancestorTeam", "createdAt", "updatedAt"];
  if (!accepts(input, [...PAGING, ...texts]) || !typed(input, texts)) return undefined;
  const query = text(input.query);
  const parent = text(input.parentTeam);
  const ancestor = text(input.ancestorTeam);
  return directory(api, input, {
    root: "teams",
    filterType: "TeamFilter",
    filter: all([
      ...since(input),
      ...(query ? [{ name: { containsIgnoreCase: query } }] : []),
      ...(parent ? [{ parent: teamFilter(parent) }] : []),
      ...(ancestor ? [{ ancestors: { some: teamFilter(ancestor) } }] : []),
    ]),
    fields: TEAM_FIELDS,
    key: "teams",
    map: teamReply,
  });
};

const USER_FIELDS =
  "id name email displayName avatarUrl admin guest active createdAt updatedAt statusLabel lastSeen";

/** The reply of `get_user` without the teams, which a list leaves out. */
function listedUser(user: Row): Row {
  const { teams: _, ...reply } = userReply({ ...user, teams: { nodes: [] } });
  return reply;
}

const listUsers: ReadHandler = async (api, input) => {
  if (!accepts(input, [...PAGING, "query", "team"]) || !typed(input, ["query", "team"]))
    return undefined;
  const query = text(input.query);
  const team = text(input.team);
  const filter = query
    ? {
        or: ["name", "displayName", "email"].map((field) => ({
          [field]: { containsIgnoreCase: query },
        })),
      }
    : undefined;
  if (!team)
    return directory(api, input, {
      root: "users",
      filterType: "UserFilter",
      filter,
      fields: USER_FIELDS,
      key: "users",
      map: listedUser,
    });
  const data = await api.read(
    `query LinearMembers($team: TeamFilter, $filter: UserFilter, $first: Int!, $after: String, $orderBy: PaginationOrderBy) {
      teams(filter: $team, first: 1) { nodes { members(filter: $filter, first: $first, after: $after, orderBy: $orderBy) { nodes { ${USER_FIELDS} } ${PAGE_INFO} } } }
    }`,
    {
      team: teamFilter(team),
      filter,
      first: pageSize(input),
      after: input.cursor,
      orderBy: input.orderBy ?? "updatedAt",
    },
  );
  const found = nodes(data.teams).at(0);
  if (!found) throw new MissingEntity("Could not find referenced Team.");
  return page(found.members, "users", nodes(found.members).map(listedUser));
};

/** Which of a team's cycles each `type` input asks for. */
const CYCLE_TYPES: Readonly<Record<string, string | undefined>> = {
  current: "isActive",
  previous: "isPrevious",
  next: "isNext",
};

/** The reply is a plain list, so every page is read. */
const listCycles: ReadHandler = async (api, input) => {
  const teamId = text(input.teamId);
  const type = text(input.type);
  if (!accepts(input, ["teamId", "type"]) || !teamId || !isUuid(teamId)) return undefined;
  if (input.type !== undefined && !(type && CYCLE_TYPES[type])) return undefined;
  const flag = type ? CYCLE_TYPES[type] : undefined;
  const filter = {
    team: { id: { eq: teamId } },
    ...(flag ? { [flag]: { eq: true } } : {}),
  };
  const cycles: Row[] = [];
  let after: unknown;
  do {
    const data = await api.read(
      `query LinearCycles($filter: CycleFilter, $after: String) { cycles(filter: $filter, first: 250, after: $after) { nodes { id number name description startsAt endsAt completedAt isActive progress createdAt updatedAt } ${PAGE_INFO} } }`,
      { filter, after },
    );
    cycles.push(...nodes(data.cycles));
    const info = row(row(data.cycles).pageInfo);
    after = info.hasNextPage === true ? info.endCursor : undefined;
  } while (after);
  return cycles;
};

const TEMPLATE_FIELDS = "id name description type updatedAt team { id key name }";

const templateReply = ({ team, description, ...template }: Row): Row => ({
  id: template.id,
  name: template.name,
  description,
  type: template.type,
  scope: asRecord(team)?.key ?? "workspace",
  updatedAt: template.updatedAt,
});

const PRIORITIES = ["No priority", "Urgent", "High", "Medium", "Low"];

/** The stored template, with its text as Markdown and the priority named. */
function templateContent(template: Row): Row {
  const stored: unknown =
    typeof template.templateData === "string"
      ? JSON.parse(template.templateData)
      : template.templateData;
  const { descriptionData, priority, title, ...rest } = asRecord(stored) ?? {};
  return {
    ...(title === undefined ? {} : { title }),
    ...(template.content || descriptionData ? { description: template.content ?? "" } : {}),
    ...(typeof priority === "number"
      ? { priority: { value: priority, name: PRIORITIES[priority] } }
      : {}),
    ...rest,
  };
}

const matchesTeam = (team: Row, value: string): boolean =>
  team.id === value ||
  [team.key, team.name].some((name) => String(name).toLowerCase() === value.toLowerCase());

const listTemplates: ReadHandler = async (api, input) => {
  if (!accepts(input, ["type", "team"]) || !typed(input, ["type", "team"])) return undefined;
  const type = text(input.type);
  const team = text(input.team);
  const data = await api.read(
    team
      ? `query LinearTeamTemplates($team: TeamFilter) { templates { ${TEMPLATE_FIELDS} } teams(filter: $team, first: 1) { nodes { id } } }`
      : `query LinearTemplates { templates { ${TEMPLATE_FIELDS} } }`,
    team ? { team: teamFilter(team) } : {},
  );
  if (team && !nodes(data.teams).length) throw new MissingEntity("Could not find referenced Team.");
  const templates = nodes({ nodes: data.templates }).filter((template) => {
    if (type && template.type !== type) return false;
    const owner = asRecord(template.team);
    return !team || !owner || matchesTeam(owner, team);
  });
  templates.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return { templates: templates.map(templateReply) };
};

const getTemplate: ReadHandler = async (api, input: InputRecord) => {
  const id = text(input.id);
  if (!accepts(input, ["id"]) || !id) return undefined;
  const data = await api.read(
    `query LinearTemplates { templates { ${TEMPLATE_FIELDS} templateData content } }`,
  );
  const found = nodes({ nodes: data.templates }).filter(
    (template) => template.id === id || String(template.name).toLowerCase() === id.toLowerCase(),
  );
  // Several templates of one name stay with the old operation's choice.
  if (found.length > 1) return undefined;
  if (!found.length) throw new MissingEntity("Could not find referenced Template.");
  const template = row(found[0]);
  const { templateData, content, ...listed } = template;
  return { ...templateReply(listed), content: templateContent({ templateData, content }) };
};

export const teams: Kind = {
  reads: {
    get_team: getTeam,
    list_teams: listTeams,
    list_users: listUsers,
    list_templates: listTemplates,
    get_template: getTemplate,
  },
  // No team in reach has cycles to compare with.
  lastResortReads: { list_cycles: listCycles },
};
