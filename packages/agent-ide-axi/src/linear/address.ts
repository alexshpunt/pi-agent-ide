import { queryOf, SourceError } from "#src/api/source.ts";

export type LinearAddress =
  | { readonly kind: "help" }
  | { readonly kind: "search"; readonly query: string }
  | { readonly kind: "comments"; readonly issue: string }
  | { readonly kind: "new-comment"; readonly issue: string }
  | LinearText;

/** One text that Linear stores. */
export type LinearText =
  | { readonly kind: "issue" | "document"; readonly id: string; readonly part: "text" | "title" }
  | { readonly kind: "comment"; readonly id: string };

const FORMS =
  "Use linear:ABC-1, linear:document/ID, one of them with /title, linear:ABC-1/comments, linear:ABC-1/comments/new, or linear:?query=words.";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const issueForm = new RegExp(
  `^linear:([a-z][a-z0-9]*-\\d+)(?:/(description|title|comments|comments/new|comments/(${uuid})))?$`,
  "iu",
);
/** The last part of the web address of a document also names it. */
const documentForm = new RegExp(
  `^linear:documents?/(?:(${uuid})|(?:[^/?]*-)?([0-9a-f]{12}))(?:/(content|title))?$`,
  "iu",
);

export function parseLinearAddress(address: string): LinearAddress {
  if (address === "linear:") return { kind: "help" };
  const query = queryOf(address.slice("linear:".length));
  if (query === "") throw new SourceError(`The query is empty. ${FORMS}`, "refused");
  if (query !== undefined) return { kind: "search", query };

  const [, name, part, comment] = issueForm.exec(address) ?? [];
  if (name !== undefined) {
    const issue = name.toUpperCase();
    if (comment !== undefined) return { kind: "comment", id: comment };
    if (part === "comments") return { kind: "comments", issue };
    if (part === "comments/new") return { kind: "new-comment", issue };
    return { kind: "issue", id: issue, part: part === "title" ? "title" : "text" };
  }
  const document = documentForm.exec(address);
  const id = document?.[1] ?? document?.[2];
  if (id !== undefined)
    return { kind: "document", id, part: document?.[3] === "title" ? "title" : "text" };
  throw new SourceError(`${address} is not an address of Linear. ${FORMS}`, "refused");
}
