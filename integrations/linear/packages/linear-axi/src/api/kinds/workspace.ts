// Custom view lists, agent skills and triage responsibility, and the paging shared by directories.
import type { InputRecord } from "#axi/types.ts";
import { accepts, isUuid, teamFilter, text, type ReadHandler } from "#axi/api/reads.ts";
import type { Kind } from "#axi/api/registry.ts";
import { nodes, page, PAGE_INFO, row, type Row } from "#axi/api/shapes.ts";
import { MissingEntity, type LinearApi } from "#axi/api/transport.ts";

export const PAGING = ["limit", "cursor", "orderBy", "includeArchived"] as const;

export const same = (value: string): Row => ({ eqIgnoreCase: value });
export const byIdOrName = (value: string, field = "name"): Row =>
  isUuid(value) ? { id: { eq: value } } : { [field]: same(value) };

/** False when a given input has another type than the old operation declares for it. */
export function typed(
  input: InputRecord,
  texts: readonly string[],
  booleans: readonly string[] = [],
): boolean {
  return (
    texts.every((key) => input[key] === undefined || text(input[key]) !== undefined) &&
    booleans.every((key) => input[key] === undefined || typeof input[key] === "boolean")
  );
}

/** Filters for the "changed after" inputs, which take a date or a duration such as -P1D. */
export function since(input: InputRecord): Row[] {
  return ["createdAt", "updatedAt"].flatMap((key) => {
    const value = text(input[key]);
    return value ? [{ [key]: { gt: value } }] : [];
  });
}

export const all = (filters: Row[]): Row | undefined =>
  filters.length ? { and: filters } : undefined;

export function pageSize(input: InputRecord, maximum = 250): number {
  const limit = typeof input.limit === "number" && input.limit >= 1 ? input.limit : 50;
  return Math.min(Math.floor(limit), maximum);
}

export interface Directory {
  root: string;
  filterType: string;
  filter?: Row;
  fields: string;
  key: string;
  map: (item: Row) => Row;
  maximum?: number;
}

/** One page of a root connection, in the reply shape of the old directory operations. */
export async function directory(api: LinearApi, input: InputRecord, from: Directory) {
  const data = await api.read(
    `query LinearDirectory($filter: ${from.filterType}, $first: Int!, $after: String, $orderBy: PaginationOrderBy, $includeArchived: Boolean) {
      ${from.root}(filter: $filter, first: $first, after: $after, orderBy: $orderBy, includeArchived: $includeArchived) { nodes { ${from.fields} } ${PAGE_INFO} }
    }`,
    {
      filter: from.filter,
      first: pageSize(input, from.maximum),
      after: input.cursor,
      orderBy: input.orderBy ?? "updatedAt",
      includeArchived: input.includeArchived === true,
    },
  );
  return page(data[from.root], from.key, nodes(data[from.root]).map(from.map));
}

/** An object by id (or slug, where Linear accepts one). */
export async function single(
  api: LinearApi,
  root: string,
  id: string,
  fields: string,
): Promise<Row> {
  const data = await api.read(
    `query LinearObject($id: String!) { ${root}(id: $id) { ${fields} } }`,
    {
      id,
    },
  );
  return row(data[root]);
}

const VIEW_FIELDS =
  "id name description icon color shared modelName slugId createdAt updatedAt owner { id name } team { id key name }";

const listViews: ReadHandler = async (api, input) => {
  const known = [...PAGING, "query", "type", "team", "shared"];
  if (!accepts(input, known) || !typed(input, ["query", "type", "team"], ["shared"]))
    return undefined;
  const query = text(input.query);
  const type = text(input.type);
  const team = text(input.team);
  return directory(api, input, {
    root: "customViews",
    filterType: "CustomViewFilter",
    filter: all([
      ...(query ? [{ name: { containsIgnoreCase: query } }] : []),
      ...(type ? [{ modelName: same(type) }] : []),
      ...(team ? [{ team: teamFilter(team) }] : []),
      ...(input.shared === undefined ? [] : [{ shared: { eq: input.shared } }]),
    ]),
    fields: VIEW_FIELDS,
    key: "customViews",
    map: ({ modelName, ...view }) => ({ ...view, type: modelName }),
  });
};

const SKILL_FIELDS =
  "id title description icon color shared teamId slugId createdAt updatedAt lastUsedAt owner { id name } creator { id name }";

const listSkills: ReadHandler = async (api, input) => {
  if (!accepts(input, ["limit", "cursor", "orderBy"])) return undefined;
  return directory(api, input, {
    root: "agentSkills",
    filterType: "AgentSkillFilter",
    fields: SKILL_FIELDS,
    key: "agentSkills",
    map: (skill) => skill,
  });
};

const getSkill: ReadHandler = async (api, input) => {
  const id = text(input.id);
  if (!accepts(input, ["id"]) || !id) return undefined;
  return single(api, "agentSkill", id, `${SKILL_FIELDS} body`);
};

/**
 * Only the reply of a team without a triage schedule is known; with one, or for one user's shifts,
 * the old operation answers.
 */
const getTriage: ReadHandler = async (api, input) => {
  const team = text(input.team);
  if (!accepts(input, ["team", "limit"]) || !team) return undefined;
  const data = await api.read(
    "query LinearTriage($filter: TeamFilter) { teams(filter: $filter, first: 1) { nodes { id key name triageEnabled triageResponsibility { id } } } }",
    { filter: teamFilter(team) },
  );
  const found = nodes(data.teams).at(0);
  if (!found) throw new MissingEntity("Could not find referenced Team.");
  if (found.triageResponsibility) return undefined;
  return {
    team: { id: found.id, key: found.key, name: found.name },
    triageEnabled: found.triageEnabled,
    currentUser: null,
  };
};

export const workspace: Kind = {
  reads: { get_triage_responsibility: getTriage },
  lastResortReads: {
    list_custom_views: listViews,
    list_agent_skills: listSkills,
    get_agent_skill: getSkill,
  },
};
