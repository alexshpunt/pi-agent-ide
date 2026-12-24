// The template and releases of a saved issue.
import { asArrayOfUnknown, asRecord, type InputRecord } from "#axi/types.ts";
import { isUuid, text } from "./reads.ts";
import { nodes, row, type Row } from "./shapes.ts";
import { MissingEntity, type LinearApi } from "./transport.ts";
import { Refused } from "./writes.ts";

const names = (value: unknown): string[] => (asArrayOfUnknown(value) ?? []).map(String);

/** Release inputs are ids or slugs; Linear stores ids. */
async function releaseIds(api: LinearApi, releases: unknown): Promise<string[]> {
  const ids: string[] = [];
  for (const release of names(releases)) {
    if (isUuid(release)) {
      ids.push(release);
      continue;
    }
    try {
      const data = await api.read("query LinearRelease($id: String!) { release(id: $id) { id } }", {
        id: release,
      });
      ids.push(String(row(data.release).id));
    } catch (error) {
      if (!(error instanceof MissingEntity)) throw error;
      throw new Refused(`Error: Could not find release "${release}"`);
    }
  }
  return ids;
}

export async function addReleaseReferences(
  api: LinearApi,
  input: InputRecord,
  fields: Row,
  creating: boolean,
): Promise<void> {
  for (const [key, field] of [
    ["setReleases", "releaseIds"],
    ["addReleases", creating ? "releaseIds" : "addedReleaseIds"],
    ["removeReleases", "removedReleaseIds"],
  ] as const)
    if (input[key] !== undefined) fields[field] = await releaseIds(api, input[key]);
}

/** The issue template of the given name or id that the team of the new issue can use. */
export async function templateInput(
  api: LinearApi,
  input: InputRecord,
  fields: Row,
): Promise<void> {
  const template = text(input.template) ?? "";
  const data = await api.read(
    "query LinearTemplates { templates { id name type templateData team { id name key } } }",
  );
  const usable = nodes({ nodes: data.templates }).filter((item) => {
    if (item.type !== "issue") return false;
    if (item.id !== template && String(item.name).toLowerCase() !== template.toLowerCase())
      return false;
    const team = asRecord(item.team);
    return !team || team.id === fields.teamId;
  });
  // A team's own template wins over a workspace one with the same name.
  const own = usable.filter((item) => asRecord(item.team));
  const found = own.length ? own : usable;
  if (!found.length) throw new Refused(`Error: Could not find issue template "${template}"`);
  const chosen = row(found[0]);
  if (found.length > 1)
    throw new Refused(`Error: Several issue templates are named "${template}". Pass its ID`);
  fields.templateId = chosen.id;
  // An empty description keeps the template body.
  if (fields.description === "") delete fields.description;
  // Given labels add to the template's own.
  if (fields.labelIds !== undefined) {
    const stored: unknown =
      typeof chosen.templateData === "string"
        ? JSON.parse(chosen.templateData)
        : chosen.templateData;
    fields.labelIds = [
      ...new Set([...names(asRecord(stored)?.labelIds), ...names(fields.labelIds)]),
    ];
  }
}
