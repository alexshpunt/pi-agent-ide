// Releases, release notes and release pipelines.
import type { InputRecord } from "#axi/types.ts";
import {
  accepts,
  byIdOrName,
  isUuid,
  releaseId,
  teamFilter,
  text,
  type ReadHandler,
} from "#axi/api/reads.ts";
import type { Kind } from "#axi/api/registry.ts";
import { nodes, PAGE_INFO, row, type Row } from "#axi/api/shapes.ts";
import { MissingEntity, type LinearApi } from "#axi/api/transport.ts";
import { create, list, mutate, Refused, sole, type WriteHandler } from "#axi/api/writes.ts";
import { all, directory, PAGING, since, single, typed } from "#axi/api/kinds/workspace.ts";

const NOTE_SUMMARY = "id title slugId url createdAt updatedAt";

const RELEASE_FIELDS =
  "id name description version commitSha slugId url startDate targetDate startedAt completedAt canceledAt createdAt updatedAt archivedAt pipeline { id name } stage { id name type }";

const releaseFields = (notes: boolean): string =>
  notes ? `${RELEASE_FIELDS} releaseNotes { ${NOTE_SUMMARY} }` : RELEASE_FIELDS;

/** The id of a pipeline given by id, slug or exact name. */
async function pipelineId(
  api: LinearApi,
  value: string,
  pick: (found: Row[]) => Row | undefined = (found) => found.at(0),
): Promise<string> {
  if (isUuid(value)) return value;
  const data = await api.read(
    "query LinearPipelines { releasePipelines(first: 250) { nodes { id name slugId } } }",
  );
  const matching = nodes(data.releasePipelines).filter(
    (item) => item.slugId === value || String(item.name).toLowerCase() === value.toLowerCase(),
  );
  const found = pick(matching);
  if (!found) throw new MissingEntity(`Could not find referenced ReleasePipeline "${value}".`);
  return String(found.id);
}

const listReleases: ReadHandler = async (api, input) => {
  const texts = ["query", "pipeline", "stage", "stageType", "version", "createdAt", "updatedAt"];
  const booleans = ["hasReleaseNotes", "includeReleaseNotes"];
  if (!accepts(input, [...PAGING, ...texts, ...booleans]) || !typed(input, texts, booleans))
    return undefined;
  const query = text(input.query);
  const pipeline = text(input.pipeline);
  const stage = text(input.stage);
  const stageType = text(input.stageType);
  const version = text(input.version);
  const like = { containsIgnoreCase: query };
  return directory(api, input, {
    root: "releases",
    filterType: "ReleaseFilter",
    filter: all([
      ...(query ? [{ or: [{ name: like }, { version: like }] }] : []),
      ...(pipeline ? [{ pipeline: { id: { eq: await pipelineId(api, pipeline) } } }] : []),
      ...(stage ? [{ stage: byIdOrName(stage) }] : []),
      ...(stageType ? [{ stage: { type: { eq: stageType } } }] : []),
      ...(version ? [{ version: { eq: version } }] : []),
      ...(input.hasReleaseNotes === undefined
        ? []
        : [{ hasReleaseNotes: { eq: input.hasReleaseNotes } }]),
      ...since(input),
    ]),
    fields: releaseFields(input.includeReleaseNotes === true),
    key: "releases",
    map: (release) => release,
  });
};

const getRelease: ReadHandler = async (api, input) => {
  const id = text(input.id);
  if (!accepts(input, ["id", "includeReleaseNotes"]) || !id) return undefined;
  return single(api, "release", id, releaseFields(input.includeReleaseNotes === true));
};

const NOTE_FIELDS = `${NOTE_SUMMARY} archivedAt releaseCount generationStatus pipeline { id name } firstRelease { id name version } lastRelease { id name version }`;

const noteFields = (content: boolean, releases: boolean): string =>
  [
    NOTE_FIELDS,
    ...(content ? ["documentContent { content }"] : []),
    ...(releases ? ["releases { id name version url }"] : []),
  ].join(" ");

function noteReply(note: Row): Row {
  const { documentContent, ...reply } = note;
  return documentContent === undefined
    ? reply
    : { ...reply, content: documentContent ? row(documentContent).content : null };
}

const listNotes: ReadHandler = async (api, input) => {
  const texts = ["query", "pipeline", "release", "createdAt", "updatedAt"];
  const booleans = ["includeContent", "includeReleases"];
  if (!accepts(input, [...PAGING, ...texts, ...booleans]) || !typed(input, texts, booleans))
    return undefined;
  const query = text(input.query);
  const pipeline = text(input.pipeline);
  const release = text(input.release);
  return directory(api, input, {
    root: "releaseNotes",
    filterType: "ReleaseNoteFilter",
    filter: all([
      ...(query ? [{ title: { containsIgnoreCase: query } }] : []),
      ...(pipeline ? [{ pipeline: { id: { eq: await pipelineId(api, pipeline) } } }] : []),
      ...(release ? [{ release: { id: { eq: await releaseId(api, release) } } }] : []),
      ...since(input),
    ]),
    fields: noteFields(input.includeContent === true, input.includeReleases === true),
    key: "releaseNotes",
    map: noteReply,
    // The content of many notes is too large for one query.
    ...(input.includeContent === true ? { maximum: 50 } : {}),
  });
};

const getNote: ReadHandler = async (api, input) => {
  const id = text(input.id);
  if (!accepts(input, ["id", "includeReleases"]) || !id) return undefined;
  return noteReply(
    await single(api, "releaseNote", id, noteFields(true, input.includeReleases === true)),
  );
};

const NESTED = {
  stages: "stages(first: 25) { nodes { id name type position color } pageInfo { hasNextPage } }",
  teams: "teams(first: 25) { nodes { id key name } pageInfo { hasNextPage } }",
};

function pipelineReply(pipeline: Row): Row {
  const reply = { ...pipeline };
  for (const key of ["stages", "teams"] as const) {
    if (!reply[key]) continue;
    const more = row(row(reply[key]).pageInfo).hasNextPage === true;
    reply[key] = nodes(reply[key]);
    if (more) reply[`${key}Truncated`] = true;
  }
  return reply;
}

const listPipelines: ReadHandler = async (api, input) => {
  const texts = ["query", "team", "type", "createdAt", "updatedAt"];
  const booleans = ["isProduction", "includeStages", "includeTeams"];
  if (!accepts(input, [...PAGING, ...texts, ...booleans]) || !typed(input, texts, booleans))
    return undefined;
  const query = text(input.query);
  const team = text(input.team);
  const type = text(input.type);
  const stages = input.includeStages === true;
  const teams = input.includeTeams === true;
  return directory(api, input, {
    root: "releasePipelines",
    filterType: "ReleasePipelineFilter",
    filter: all([
      ...(query ? [{ name: { containsIgnoreCase: query } }] : []),
      ...(team ? [{ teams: { some: teamFilter(team) } }] : []),
      ...(type ? [{ type: { eq: type } }] : []),
      ...(input.isProduction === undefined ? [] : [{ isProduction: { eq: input.isProduction } }]),
      ...since(input),
    ]),
    fields: [
      "id name slugId type isProduction url createdAt updatedAt archivedAt",
      ...(stages ? [NESTED.stages] : []),
      ...(teams ? [NESTED.teams] : []),
    ].join(" "),
    key: "releasePipelines",
    map: pipelineReply,
    // Nested lists count against the query limit of 10,000.
    ...(stages || teams ? { maximum: 50 } : {}),
  });
};

const onePipeline =
  (value: string) =>
  (found: Row[]): Row | undefined =>
    sole(found, `release pipelines named "${value}"`);

const DATES = ["startDate", "targetDate", "startedAt", "completedAt"];
const PLAIN_RELEASE = ["name", "description", "version", "commitSha", "createdAt"];

/** The id of a stage given by id, exact name or lifecycle type, within one pipeline. */
async function stageId(api: LinearApi, pipeline: string, value: string): Promise<string> {
  if (isUuid(value)) return value;
  const data = await single(
    api,
    "releasePipeline",
    pipeline,
    `stages(first: 50) { nodes { id name type } ${PAGE_INFO} }`,
  );
  const stages = nodes(data.stages);
  const wanted = value.toLowerCase();
  const found =
    stages.find((item) => String(item.name).toLowerCase() === wanted) ??
    stages.find((item) => item.type === wanted);
  if (!found) throw new Refused(`Could not find referenced ReleaseStage: ${value}.`);
  return String(found.id);
}

const saveRelease: WriteHandler = async ({ api }, input) => {
  if (!accepts(input, ["id", "pipeline", "stage", ...PLAIN_RELEASE, ...DATES])) return undefined;
  const id = text(input.id);
  const pipeline = text(input.pipeline);
  const stage = text(input.stage);
  // A release cannot change its pipeline or creation date.
  if (id && (pipeline || input.createdAt !== undefined)) return undefined;
  if (!id && (!pipeline || !text(input.name)))
    throw new Refused("A new release needs a name and a pipeline.");
  const data: Row = {};
  for (const key of [...PLAIN_RELEASE, ...DATES])
    if (input[key] !== undefined) data[key] = input[key];
  const target = pipeline ? await pipelineId(api, pipeline, onePipeline(pipeline)) : undefined;
  if (target) data.pipelineId = target;
  if (stage) {
    const of =
      target ??
      String(row((await single(api, "release", id ?? "", "pipeline { id }")).pipeline).id);
    data.stageId = await stageId(api, of, stage);
  }
  if (!id) return create(api, "release", RELEASE_FIELDS, data);
  const result = await mutate(
    api,
    "releaseUpdate",
    { id: ["String!", id], input: ["ReleaseUpdateInput!", data] },
    `release { ${RELEASE_FIELDS} }`,
  );
  return row(result.release);
};

async function rangeInput(api: LinearApi, input: InputRecord): Promise<Row> {
  const data: Row = {};
  if (input.releases !== undefined) {
    const ids: string[] = [];
    for (const item of list(input.releases)) ids.push(await releaseId(api, item));
    data.releaseIds = ids;
  }
  for (const [from, to] of [
    ["rangeFromRelease", "rangeFromReleaseId"],
    ["rangeToRelease", "rangeToReleaseId"],
  ] as const) {
    const value = text(input[from]);
    if (value) data[to] = await releaseId(api, value);
  }
  return data;
}

const saveNote: WriteHandler = async ({ api }, input) => {
  // Partial edits (`patch`) stay with the old operation.
  const known = [
    "id",
    "pipeline",
    "title",
    "content",
    "releases",
    "rangeFromRelease",
    "rangeToRelease",
  ];
  if (!accepts(input, known)) return undefined;
  const id = text(input.id);
  const pipeline = text(input.pipeline);
  if (id && pipeline) return undefined;
  if (!id && !pipeline) throw new Refused("New release notes need a pipeline.");
  const data: Row = await rangeInput(api, input);
  if (input.title !== undefined) data.title = input.title;
  if (input.content !== undefined) data.content = input.content;
  if (pipeline) data.pipelineId = await pipelineId(api, pipeline, onePipeline(pipeline));
  const selection = noteFields(true, true);
  if (!id) return noteReply(await create(api, "releaseNote", selection, data));
  const result = await mutate(
    api,
    "releaseNoteUpdate",
    { id: ["String!", id], input: ["ReleaseNoteUpdateInput!", data] },
    `releaseNote { ${selection} }`,
  );
  return noteReply(row(result.releaseNote));
};

export const releases: Kind = {
  lastResortReads: {
    list_releases: listReleases,
    get_release: getRelease,
    list_release_notes: listNotes,
    get_release_note: getNote,
    list_release_pipelines: listPipelines,
  },
  lastResortWrites: { save_release: saveRelease, save_release_note: saveNote },
};
