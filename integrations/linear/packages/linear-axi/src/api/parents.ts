// Comment parents other than an issue: a project, initiative, document, milestone or status update.
import type { InputRecord } from "#axi/types.ts";
import { entityFilter, INITIATIVE_IDENTIFIER, isUuid, text } from "./reads.ts";
import { nodes, row, type Row } from "./shapes.ts";
import { MissingEntity, type LinearApi } from "./transport.ts";

export const COMMENT_PARENTS = [
  "projectId",
  "initiativeId",
  "documentId",
  "milestoneId",
  "statusUpdateId",
] as const;

export interface CommentParent {
  /** Selects the comments on it. */
  filter: Row;
  /** Fields of `CommentCreateInput` that put a comment on it. */
  create: Row;
}

async function entity(api: LinearApi, root: string, id: string, fields = "id"): Promise<Row> {
  const data = await api.read(
    `query LinearParent($id: String!) { ${root}(id: $id) { ${fields} } }`,
    { id },
  );
  return row(data[root]);
}

/** The one object the filter matches. */
async function only(
  api: LinearApi,
  root: "projects" | "initiatives",
  type: string,
  filter: Row | undefined,
  what: string,
  named: string,
): Promise<Row> {
  const data = await api.read(
    `query LinearParentNamed($filter: ${type}) { ${root}(filter: $filter, first: 2) { nodes { id } } }`,
    { filter },
  );
  const found = nodes(data[root]);
  if (found.length > 1) throw new MissingEntity(`Several ${root} match "${named}". Pass the ID.`);
  if (!found.length) throw new MissingEntity(`Could not find referenced ${what} "${named}".`);
  return row(found[0]);
}

async function statusUpdate(api: LinearApi, id: string, type: unknown): Promise<CommentParent> {
  const on = (kind: "project" | "initiative"): CommentParent => ({
    filter: { [`${kind}Update`]: { id: { eq: id } } },
    create: { [`${kind}UpdateId`]: id },
  });
  if (type === "project" || type === "initiative") {
    await entity(api, `${type}Update`, id);
    return on(type);
  }
  try {
    await entity(api, "projectUpdate", id);
    return on("project");
  } catch (error) {
    if (!(error instanceof MissingEntity)) throw error;
    await entity(api, "initiativeUpdate", id);
    return on("initiative");
  }
}

/**
 * The parent an input names, or undefined when it names none or several, or in a way this API
 * cannot express.
 */
export async function commentParent(
  api: LinearApi,
  input: InputRecord,
): Promise<CommentParent | undefined> {
  const named = COMMENT_PARENTS.filter((key) => input[key] !== undefined);
  const key = named.at(0);
  if (named.length !== 1 || !key || input.issueId !== undefined) return undefined;
  const value = text(input[key]);
  if (!value) return undefined;
  switch (key) {
    case "projectId": {
      const found = isUuid(value)
        ? await entity(api, "project", value)
        : await only(api, "projects", "ProjectFilter", entityFilter(value), "Project", value);
      return { filter: { project: { id: { eq: found.id } } }, create: { projectId: found.id } };
    }
    case "initiativeId": {
      const found =
        isUuid(value) || INITIATIVE_IDENTIFIER.test(value)
          ? await entity(api, "initiative", value)
          : await only(
              api,
              "initiatives",
              "InitiativeFilter",
              entityFilter(value),
              "Initiative",
              value,
            );
      return {
        filter: { initiative: { id: { eq: found.id } } },
        create: { initiativeId: found.id },
      };
    }
    case "documentId": {
      const found = await entity(api, "document", value, "id documentContentId");
      return {
        filter: { documentContent: { document: { id: { eq: found.id } } } },
        create: { documentContentId: found.documentContentId },
      };
    }
    case "milestoneId": {
      const found = await entity(api, "projectMilestone", value, "id documentContent { id }");
      return {
        filter: { documentContent: { projectMilestone: { id: { eq: found.id } } } },
        create: { documentContentId: row(found.documentContent).id },
      };
    }
    default: {
      return statusUpdate(api, value, input.statusUpdateType);
    }
  }
}
