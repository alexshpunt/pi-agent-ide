// Initiatives and project or initiative updates.
// The initiative operations themselves are not in this integration's operation catalog.
import type { InputRecord } from "#axi/types.ts";
import { entityFilter } from "#axi/api/kinds/projects.ts";
import { accepts, text, userFilter, type ReadHandler } from "#axi/api/reads.ts";
import type { Kind } from "#axi/api/registry.ts";
import { nodes, page, PAGE_INFO, row, type Row } from "#axi/api/shapes.ts";
import type { LinearApi } from "#axi/api/transport.ts";
import { create, given, mutate, Refused, type WriteHandler } from "#axi/api/writes.ts";

/** What differs between the two kinds of update; `type` of the old operations selects one. */
const UPDATES = {
  project: {
    entity: "projectUpdate",
    list: "projectUpdates",
    parent: "project",
    root: "projects",
    filterType: "ProjectFilter",
    name: "ProjectUpdate",
  },
  initiative: {
    entity: "initiativeUpdate",
    list: "initiativeUpdates",
    parent: "initiative",
    root: "initiatives",
    filterType: "InitiativeFilter",
    name: "InitiativeUpdate",
  },
} as const;

type UpdateKind = (typeof UPDATES)[keyof typeof UPDATES];

const updateKind = (type: unknown): UpdateKind | undefined =>
  type === "project" || type === "initiative" ? UPDATES[type] : undefined;

const updateFields = (kind: UpdateKind): string =>
  `id body health createdAt updatedAt url user { id name } ${kind.parent} { id name }`;

function updateReply(kind: UpdateKind, update: Row): Row {
  return {
    id: update.id,
    body: update.body,
    health: update.health,
    createdAt: update.createdAt,
    updatedAt: update.updatedAt,
    url: update.url,
    user: update.user ?? null,
    [kind.parent]: update[kind.parent],
  };
}

const getStatusUpdates: ReadHandler = async (api, input) => {
  const { type, id, limit, cursor, orderBy, includeArchived, user, createdAt, updatedAt } = input;
  const kind = updateKind(type);
  const known = ["type", "id", "limit", "cursor", "orderBy", "includeArchived", "user"];
  if (!kind || !accepts(input, [...known, "createdAt", "updatedAt", kind.parent])) return undefined;
  const parent = text(input[kind.parent]);
  const author = text(user);
  const and: Row[] = [
    ...(text(id) ? [{ id: { eq: id } }] : []),
    ...(parent ? [{ [kind.parent]: entityFilter(parent) }] : []),
    ...(author ? [{ user: userFilter(author) }] : []),
    ...(createdAt ? [{ createdAt: { gt: createdAt } }] : []),
    ...(updatedAt ? [{ updatedAt: { gt: updatedAt } }] : []),
  ];
  const data = await api.read(
    `query LinearStatusUpdates($filter: ${kind.name}Filter, $first: Int!, $after: String, $orderBy: PaginationOrderBy, $includeArchived: Boolean) {
      ${kind.list}(filter: $filter, first: $first, after: $after, orderBy: $orderBy, includeArchived: $includeArchived) { nodes { ${updateFields(kind)} } ${PAGE_INFO} }
    }`,
    {
      filter: and.length ? { and } : undefined,
      first: Math.min(typeof limit === "number" && limit > 0 ? limit : 50, 250),
      after: cursor,
      orderBy: orderBy ?? "updatedAt",
      includeArchived: includeArchived === true,
    },
  );
  return page(
    data[kind.list],
    "statusUpdates",
    nodes(data[kind.list]).map((update) => updateReply(kind, update)),
  );
};

/** The id of the project or initiative a new update belongs to. */
async function parentId(api: LinearApi, kind: UpdateKind, value: string): Promise<string> {
  const data = await api.read(
    `query LinearUpdateParent($filter: ${kind.filterType}) { ${kind.root}(filter: $filter, first: 1) { nodes { id } } }`,
    { filter: entityFilter(value) },
  );
  const found = nodes(data[kind.root]).at(0);
  if (!found) throw new Refused(`Error: Could not find ${kind.parent} "${value}"`);
  return String(found.id);
}

const saveStatusUpdate: WriteHandler = async ({ api }, input: InputRecord) => {
  const kind = updateKind(input.type);
  const known = ["type", "id", "body", "health", "isDiffHidden"];
  if (!kind || !accepts(input, [...known, kind.parent])) return undefined;
  const fields: Row = {};
  for (const key of ["body", "health"]) if (input[key] !== undefined) fields[key] = input[key];
  const id = given(input.id);
  if (!id) {
    const parent = given(input[kind.parent]);
    if (!parent) throw new Refused(`Error: \`${kind.parent}\` is required to create an update.`);
    return updateReply(
      kind,
      await create(api, kind.entity, updateFields(kind), {
        ...fields,
        ...(input.isDiffHidden === undefined ? {} : { isDiffHidden: input.isDiffHidden }),
        [`${kind.parent}Id`]: await parentId(api, kind, parent),
      }),
    );
  }
  const result = await mutate(
    api,
    `${kind.entity}Update`,
    { id: ["String!", id], input: [`${kind.name}UpdateInput!`, fields] },
    `${kind.entity} { ${updateFields(kind)} }`,
  );
  return updateReply(kind, row(result[kind.entity]));
};

/** Linear archives an update; it has no hard delete for one. */
const deleteStatusUpdate: WriteHandler = async ({ api }, input) => {
  const kind = updateKind(input.type);
  const id = given(input.id);
  if (!kind || !id || !accepts(input, ["type", "id"])) return undefined;
  await mutate(api, `${kind.entity}Archive`, { id: ["String!", id] });
  return { success: true, id };
};

export const initiatives: Kind = {
  // No update exists to compare the reply with.
  lastResortReads: { get_status_updates: getStatusUpdates },
  lastResortWrites: {
    save_status_update: saveStatusUpdate,
    delete_status_update: deleteStatusUpdate,
  },
};
