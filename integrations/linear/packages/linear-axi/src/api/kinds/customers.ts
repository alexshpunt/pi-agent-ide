// Customers and customer needs.
import {
  accepts,
  byIdOrName,
  entityFilter,
  isUuid,
  issueFilter,
  PROJECT_IDENTIFIER,
  same,
  text,
  userFilter,
  type ReadHandler,
} from "#axi/api/reads.ts";
import type { Kind } from "#axi/api/registry.ts";
import { row, type Row } from "#axi/api/shapes.ts";
import { mutate, References, Refused, sole, type WriteHandler } from "#axi/api/writes.ts";
import { all, directory, PAGING, since, typed } from "#axi/api/kinds/workspace.ts";

const CUSTOMER_FIELDS =
  "id name domains externalIds logoUrl revenue size slugId url createdAt updatedAt archivedAt approximateNeedCount owner { id name } status { id name displayName } tier { id name displayName }";
const CUSTOMER_NEEDS =
  "needs { id body priority url createdAt updatedAt issue { identifier title } project { id name } }";

const listCustomers: ReadHandler = async (api, input) => {
  const texts = ["query", "domain", "owner", "status", "tier", "createdAt", "updatedAt"];
  const known = [...PAGING, ...texts, "externalIds", "includeNeeds"];
  const external = input.externalIds;
  if (!accepts(input, known) || !typed(input, texts, ["includeNeeds"])) return undefined;
  if (external !== undefined && !Array.isArray(external)) return undefined;
  const query = text(input.query);
  const domain = text(input.domain);
  const owner = text(input.owner);
  const status = text(input.status);
  const tier = text(input.tier);
  return directory(api, input, {
    root: "customers",
    filterType: "CustomerFilter",
    filter: all([
      ...(query ? [{ name: { containsIgnoreCase: query } }] : []),
      ...(domain ? [{ domains: { some: same(domain) } }] : []),
      ...(external ? [{ externalIds: { some: { in: external } } }] : []),
      ...(owner ? [{ owner: userFilter(owner) }] : []),
      ...(status ? [{ status: byIdOrName(status) }] : []),
      ...(tier ? [{ tier: byIdOrName(tier, "displayName") }] : []),
      ...since(input),
    ]),
    fields: input.includeNeeds === true ? `${CUSTOMER_FIELDS} ${CUSTOMER_NEEDS}` : CUSTOMER_FIELDS,
    key: "customers",
    map: (customer) => customer,
    // Every need of a customer comes with it.
    ...(input.includeNeeds === true ? { maximum: 50 } : {}),
  });
};

const NEED_FIELDS =
  "id body priority url createdAt updatedAt archivedAt customer { id name } issue { id identifier title } project { id name } attachment { id url } creator { id name }";

// A project identifier is also accepted where an issue is asked for.
const listNeeds: ReadHandler = async (api, input) => {
  // Which needs an initiative covers cannot be filtered in the public API.
  if (!accepts(input, [...PAGING, "issue", "project"]) || !typed(input, ["issue", "project"]))
    return undefined;
  const issue = text(input.issue);
  const asProject = issue && PROJECT_IDENTIFIER.test(issue) ? issue : undefined;
  const projects = [text(input.project), asProject].filter((value) => value !== undefined);
  const filters: Row[] = projects.map((value) => ({ project: entityFilter(value) }));
  if (issue && !asProject) {
    const filter = issueFilter(issue);
    if (!filter) return undefined;
    filters.push({ issue: filter });
  }
  return directory(api, input, {
    root: "customerNeeds",
    filterType: "CustomerNeedFilter",
    filter: all(filters),
    fields: NEED_FIELDS,
    key: "needs",
    map: (need) => need,
  });
};

const saveNeed: WriteHandler = async ({ api }, input) => {
  const known = ["id", "body", "customer", "issue", "priority", "source"];
  // The public API cannot attach a need to a project directly.
  if (!accepts(input, known) || !typed(input, ["id", "body", "customer", "issue", "source"]))
    return undefined;
  const id = text(input.id);
  const body = text(input.body);
  const customer = text(input.customer);
  const issue = text(input.issue);
  if (issue && PROJECT_IDENTIFIER.test(issue)) return undefined;
  if (!id && !body) throw new Refused("A new customer need needs a body.");
  const data: Row = {};
  if (body) data.body = body;
  if (typeof input.priority === "number") data.priority = input.priority;
  if (input.source !== undefined) data.attachmentUrl = input.source;
  const references = new References();
  if (customer && isUuid(customer)) data.customerId = customer;
  else if (customer)
    references.add(
      "customers",
      "CustomerFilter",
      { name: same(customer) },
      `Could not find referenced Customer: ${customer}.`,
      (found) => (data.customerId = found.id),
      (found) => sole(found, `customers named "${customer}"`),
    );
  if (issue)
    references.add(
      "issues",
      "IssueFilter",
      issueFilter(issue),
      `Could not find referenced Issue: ${issue}.`,
      (found) => (data.issueId = found.id),
      (found) => sole(found, `issues named "${issue}"`),
    );
  await references.resolve(api);
  const result = id
    ? await mutate(
        api,
        "customerNeedUpdate",
        { id: ["String!", id], input: ["CustomerNeedUpdateInput!", data] },
        `need { ${NEED_FIELDS} }`,
      )
    : await mutate(
        api,
        "customerNeedCreate",
        { input: ["CustomerNeedCreateInput!", data] },
        `need { ${NEED_FIELDS} }`,
      );
  return row(result.need);
};

export const customers: Kind = {
  lastResortReads: { list_customers: listCustomers, list_customer_needs: listNeeds },
  lastResortWrites: { save_customer_need: saveNeed },
};
