// Documents and attachments.
import type { InputRecord } from "#axi/types.ts";
import {
  accepts,
  entityFilter,
  isUuid,
  teamFilter,
  text,
  type ReadHandler,
} from "#axi/api/reads.ts";
import type { Kind } from "#axi/api/registry.ts";
import { nodes, row, type Row } from "#axi/api/shapes.ts";
import type { LinearApi } from "#axi/api/transport.ts";
import {
  byId,
  create,
  given,
  keyIs,
  mutate,
  preferred,
  References,
  Refused,
  sole,
  type WriteHandler,
} from "#axi/api/writes.ts";
import { all, directory, PAGING, since, typed } from "#axi/api/kinds/workspace.ts";

/** Reply fields of a document and what selects each. */
const DOCUMENT_FIELDS = {
  id: "",
  title: "title",
  content: "content",
  icon: "icon",
  color: "color",
  url: "url",
  slugId: "slugId",
  createdAt: "createdAt",
  updatedAt: "updatedAt",
  archivedAt: "archivedAt",
  creator: "creator { id name }",
  updatedBy: "updatedBy { id name }",
  project: "project { id name }",
  initiative: "initiative { id name }",
  team: "team { id name }",
  issue: "issue { identifier title }",
  cycle: "cycle { id name number }",
  private: "personalUser { id }",
  workspace: "isWorkspaceLevel",
  parentDocument: "parentDocument { id title }",
} as const;

type DocumentField = keyof typeof DOCUMENT_FIELDS;
const ALL_FIELDS = Object.keys(DOCUMENT_FIELDS) as DocumentField[];
const selection = (fields: readonly DocumentField[]): string =>
  ["id", ...fields.map((field) => DOCUMENT_FIELDS[field])].join(" ");

function documentValue(document: Row, field: DocumentField): unknown {
  if (field === "content") return document.content ?? "";
  if (field === "private") return Boolean(document.personalUser);
  if (field === "workspace") return document.isWorkspaceLevel;
  if (field === "issue") {
    const issue = document.issue ? row(document.issue) : undefined;
    return issue ? { id: issue.identifier, title: issue.title } : null;
  }
  return document[field] ?? null;
}

const documentReply = (document: Row, fields: readonly DocumentField[] = ALL_FIELDS): Row =>
  Object.fromEntries(
    (fields.includes("id") ? fields : [...fields, "id" as const]).map((field) => [
      field,
      documentValue(document, field),
    ]),
  );

/** A list shows only the start of a long text, as the old operation did. */
const CUT = "… (truncated, use `get_document` for full description)";
const LISTED_CONTENT = 500;
const listed = (reply: Row): Row =>
  typeof reply.content === "string" && reply.content.length > LISTED_CONTENT
    ? { ...reply, content: reply.content.slice(0, LISTED_CONTENT - CUT.length) + CUT }
    : reply;

const getDocument: ReadHandler = async (api, input) => {
  const id = text(input.id);
  if (!accepts(input, ["id"]) || !id) return undefined;
  const parent = isUuid(id) ? { id: { eq: id } } : { slugId: { eq: id.split("-").at(-1) } };
  const data = await api.read(
    `query LinearDocument($id: String!, $children: DocumentFilter) {
      document(id: $id) { ${selection(ALL_FIELDS)} sharedWith { user { id name } } }
      documents(filter: $children, first: 100) { nodes { id title } pageInfo { hasNextPage } }
    }`,
    { id, children: { parentDocument: parent } },
  );
  const document = row(data.document);
  const children = row(data.documents);
  // More sub-documents than one page holds stay with the old operation.
  if (row(children.pageInfo).hasNextPage === true) return undefined;
  const { parentDocument, ...reply } = documentReply(document);
  return {
    ...reply,
    sharedWith: nodes({ nodes: document.sharedWith }).map((share) => share.user),
    parentDocument,
    subDocuments: nodes(children),
  };
};

/** Filters of `list_documents`, by input name. */
const LIST_FILTERS: Readonly<Record<string, ((value: string) => Row | undefined) | undefined>> = {
  projectId: (value) => ({ project: entityFilter(value) }),
  initiativeId: (value) => ({ initiative: entityFilter(value) }),
  teamId: (value) => ({ team: teamFilter(value) }),
  creatorId: (value) => ({ creator: { id: { eq: value } } }),
};

const listDocuments: ReadHandler = async (api, input) => {
  const known = [
    ...PAGING,
    "query",
    "fields",
    "createdAt",
    "updatedAt",
    ...Object.keys(LIST_FILTERS),
  ];
  const texts = ["query", "createdAt", "updatedAt", ...Object.keys(LIST_FILTERS)];
  if (!accepts(input, known) || !typed(input, texts)) return undefined;
  const fields = input.fields === undefined ? ALL_FIELDS : input.fields;
  if (
    !Array.isArray(fields) ||
    !fields.every((field) => typeof field === "string" && Object.hasOwn(DOCUMENT_FIELDS, field))
  )
    return undefined;
  const filters = since(input);
  for (const [key, build] of Object.entries(LIST_FILTERS)) {
    const value = text(input[key]);
    if (value === undefined) continue;
    const filter = build?.(value);
    if (!filter) return undefined;
    filters.push(filter);
  }
  const query = text(input.query);
  if (query)
    filters.push({
      or: [{ title: { containsIgnoreCase: query } }, { searchableContent: { contains: query } }],
    });
  const chosen = fields as DocumentField[];
  return directory(api, input, {
    root: "documents",
    filterType: "DocumentFilter",
    filter: all(filters),
    fields: selection(chosen),
    key: "documents",
    map: (document) => listed(documentReply(document, chosen)),
  });
};

/** The old operation returned a Linear-hosted file's content; only its metadata is served here. */
const getAttachment: ReadHandler = async (api, input) => {
  const id = text(input.id);
  if (!accepts(input, ["id", "format"]) || !id || input.format !== "url") return undefined;
  const data = await api.read(
    "query LinearAttachment($id: String!) { attachment(id: $id) { id title subtitle url } }",
    { id },
  );
  return attachmentReply(row(data.attachment));
};

const attachmentReply = ({ subtitle, ...attachment }: Row): Row => ({
  ...attachment,
  ...(subtitle ? { subtitle } : {}),
});

/** The issue of a write, by the id or identifier given. */
async function issueId(api: LinearApi, issue: string): Promise<string> {
  const data = await api.read("query LinearIssueId($id: String!) { issue(id: $id) { id } }", {
    id: issue,
  });
  return String(row(data.issue).id);
}

const SAVE_INPUTS = [
  "id",
  "title",
  "content",
  "icon",
  "color",
  "project",
  "issue",
  "initiative",
  "cycle",
  "team",
];

const saveDocument: WriteHandler = async ({ api }, input) => {
  // A partial edit needs the old operation, which applies it to the current content.
  if (!accepts(input, SAVE_INPUTS) || !typed(input, SAVE_INPUTS)) return undefined;
  const id = given(input.id);
  const parents = ["project", "issue", "initiative", "cycle", "team"].filter((key) =>
    given(input[key]),
  );
  const contextTeam = given(input.cycle) && given(input.team);
  if (parents.length > (contextTeam ? 2 : 1))
    throw new Refused("Error: A document belongs to one parent; pass only one of them.");
  if (!id && (!given(input.title) || !parents.length))
    throw new Refused(
      "Error: A new document needs a `title` and one of project, issue, initiative, cycle or team.",
    );
  const fields: Row = {};
  for (const key of ["title", "content", "icon", "color"] as const)
    if (input[key] !== undefined) fields[key] = input[key];
  await addParent(api, input, fields);
  const chosen = selection(ALL_FIELDS);
  if (!id) return documentReply(await create(api, "document", chosen, fields));
  const data = await mutate(
    api,
    "documentUpdate",
    { id: ["String!", id], input: ["DocumentUpdateInput!", fields] },
    `document { ${chosen} }`,
  );
  return documentReply(row(data.document));
};

async function addParent(api: LinearApi, input: InputRecord, fields: Row): Promise<void> {
  const issue = given(input.issue);
  if (issue) {
    fields.issueId = await issueId(api, issue);
    return;
  }
  const references = new References();
  const named = (
    root: string,
    type: string,
    value: string,
    filter: Row | undefined,
    field: string,
    pick?: (found: Row[]) => Row | undefined,
    selection?: string,
  ) =>
    references.add(
      root,
      type,
      filter,
      `Error: Could not find ${root.slice(0, -1)} "${value}"`,
      (found) => (fields[field] = found.id),
      pick ?? ((found) => sole(found, `${root} named "${value}"`)),
      selection,
    );
  const project = given(input.project);
  const initiative = given(input.initiative);
  const cycle = given(input.cycle);
  const team = given(input.team);
  if (project) named("projects", "ProjectFilter", project, entityFilter(project), "projectId");
  if (initiative)
    named("initiatives", "InitiativeFilter", initiative, entityFilter(initiative), "initiativeId");
  if (cycle) {
    if (isUuid(cycle)) fields.cycleId = cycle;
    else {
      if (!team) throw new Refused("Error: Pass `team` to name a cycle by name or number.");
      const number = /^\d+$/u.test(cycle)
        ? { number: { eq: Number(cycle) } }
        : { name: { eqIgnoreCase: cycle } };
      const ofKey = (found: Row[]): Row | undefined =>
        sole(
          preferred(found, (item) => keyIs(team)(item.team)),
          `cycles named "${cycle}"`,
        );
      const filter = { ...number, team: teamFilter(team) };
      named("cycles", "CycleFilter", cycle, filter, "cycleId", ofKey, "id team { key }");
    }
  } else if (team) {
    const ofKey = (found: Row[]) => sole(preferred(found, keyIs(team)), `teams named "${team}"`);
    named("teams", "TeamFilter", team, teamFilter(team), "teamId", ofKey, "id key");
  }
  await references.resolve(api);
}

/** Records an uploaded file, or any link, on an issue. */
const attachFromUpload: WriteHandler = async ({ api }, input) => {
  const known = ["issue", "assetUrl", "title", "subtitle"];
  const issue = given(input.issue);
  const url = given(input.assetUrl);
  if (!accepts(input, known) || !typed(input, known) || !issue || !url) return undefined;
  const fields: Row = {
    issueId: await issueId(api, issue),
    url,
    title: given(input.title) ?? url.split("/").at(-1),
    ...(given(input.subtitle) ? { subtitle: input.subtitle } : {}),
  };
  return attachmentReply(await create(api, "attachment", "id title subtitle url", fields));
};

/** Reserves an upload slot; nothing appears on the issue until the file is finalized. */
const prepareUpload: WriteHandler = async ({ api }, input) => {
  const known = ["issue", "filename", "contentType", "size", "title", "subtitle"];
  const issue = given(input.issue);
  const filename = given(input.filename);
  const contentType = given(input.contentType);
  const { size } = input;
  if (!accepts(input, known) || !issue || !filename || !contentType) return undefined;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) return undefined;
  const id = await issueId(api, issue);
  const payload = await mutate(
    api,
    "fileUpload",
    {
      contentType: ["String!", contentType],
      filename: ["String!", filename],
      size: ["Int!", size],
    },
    "uploadFile { assetUrl uploadUrl headers { key value } }",
  );
  const upload = row(payload.uploadFile);
  const headers = nodes({ nodes: upload.headers }).map(
    ({ key, value }) => [String(key), String(value)] as const,
  );
  const finalize: Row = { issue, assetUrl: upload.assetUrl };
  for (const key of ["title", "subtitle"]) if (input[key] !== undefined) finalize[key] = input[key];
  return {
    issueId: id,
    assetUrl: upload.assetUrl,
    expiresInSeconds: 60,
    nextAction:
      "Immediately upload this file with uploadRequest, then call create_attachment_from_upload. If uploading multiple files, finish prepare -> PUT -> create_attachment_from_upload for one file before preparing the next.",
    uploadRequest: {
      method: "PUT",
      url: upload.uploadUrl,
      headers: {
        "content-type": contentType,
        "cache-control": "public, max-age=31536000",
        ...Object.fromEntries(headers),
      },
    },
    finalize: { tool: "create_attachment_from_upload", input: finalize },
  };
};

export const documents: Kind = {
  reads: {
    get_document: getDocument,
    list_documents: listDocuments,
    get_attachment: getAttachment,
  },
  lastResortWrites: {
    // With its finalize step: a reserved upload was never attached to anything.
    prepare_attachment_upload: prepareUpload,
    save_document: saveDocument,
    create_attachment_from_upload: attachFromUpload,
    delete_attachment: byId("attachmentDelete"),
  },
  // Linear's search ranks differently from the old operation's.
  unproven: { list_documents: (input) => input.query !== undefined },
};
