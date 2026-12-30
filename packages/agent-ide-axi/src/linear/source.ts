import { createHash } from "node:crypto";

import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";

import {
  LinearAxiError,
  queryLinear,
  runLinearAxi,
  toonFields,
  withTextFile,
} from "#src/api/linear-axi.ts";
import {
  addressLines,
  SourceError,
  wordsOf,
  type SourceContext,
  type TextSource,
} from "#src/api/source.ts";
import { parseLinearAddress, type LinearText } from "./address.ts";

const HELP = `linear: gives the text of issues, comments and documents. linear-axi does the work.

linear:ABC-1                  the description of an issue
linear:ABC-1/title            its title
linear:ABC-1/comments         all its comments, each one with its address
linear:ABC-1/comments/new     write a new comment here
linear:document/ID            the text of a document. ID is the end of its web address
linear:document/ID/title      its title
linear:?query=words           all issues and comments that contain each of the words, as address:line:text

read, edit and write work with the texts. A search does not read archived issues or documents:
linear-axi search documents --query words finds documents, but not all of them.
Everything else is a command: linear-axi issues create, linear-axi issues update --id ABC-1 --state Done.
`;

const PAGE = 50;
const MAX_RESULTS = 1000;

const nullableText = Type.Union([Type.String(), Type.Null()]);
const named = Type.Union([Type.Object({ name: Type.String() }), Type.Null()]);
const pageOf = <Node extends TSchema>(node: Node) =>
  Type.Object({
    nodes: Type.Array(node),
    pageInfo: Type.Object({ hasNextPage: Type.Boolean(), endCursor: nullableText }),
  });
const PAGE_INFO = "pageInfo{hasNextPage endCursor}";

const issueSchema = Type.Object({
  issue: Type.Object({ title: Type.String(), text: nullableText }),
});
const documentSchema = Type.Object({
  document: Type.Object({ title: Type.String(), text: nullableText }),
});
const commentSchema = Type.Object({ comment: Type.Object({ text: Type.String() }) });

const commentsSchema = Type.Object({
  issue: Type.Object({
    page: pageOf(
      Type.Object({
        id: Type.String(),
        body: Type.String(),
        createdAt: Type.String(),
        quotedText: nullableText,
        user: named,
        botActor: Type.Union([Type.Object({ name: nullableText }), Type.Null()]),
        externalUser: named,
        parent: Type.Union([Type.Object({ id: Type.String() }), Type.Null()]),
      }),
    ),
  }),
});
const COMMENTS = `query($id:String!,$after:String){issue(id:$id){page:comments(first:${PAGE},after:$after){
  nodes{id body createdAt quotedText user{name} botActor{name} externalUser{name} parent{id}} ${PAGE_INFO}}}}`;

const foundIssuesSchema = Type.Object({
  page: pageOf(
    Type.Object({ identifier: Type.String(), title: Type.String(), description: nullableText }),
  ),
});
const FOUND_ISSUES = `query($filter:IssueFilter,$after:String){page:issues(first:${PAGE},after:$after,filter:$filter){
  nodes{identifier title description} ${PAGE_INFO}}}`;

const foundCommentsSchema = Type.Object({
  page: pageOf(
    Type.Object({
      id: Type.String(),
      body: Type.String(),
      issue: Type.Object({ identifier: Type.String() }),
    }),
  ),
});
const FOUND_COMMENTS = `query($filter:CommentFilter,$after:String){page:comments(first:${PAGE},after:$after,filter:$filter){
  nodes{id body issue{identifier}} ${PAGE_INFO}}}`;

export const linearSource: TextSource = {
  scheme: "linear:",
  example: "linear:ABC-1",
  async read(address, context) {
    const target = parseLinearAddress(address);
    if (target.kind === "help") return HELP;
    // Nothing is there yet. A write to it creates the comment.
    if (target.kind === "new-comment") return "";
    return explained(address, () => {
      if (target.kind === "search") return search(target.query, context);
      if (target.kind === "comments") return comments(target.issue, context);
      return textOf(target, context);
    });
  },
  async write(address, text, before, context) {
    const target = parseLinearAddress(address);
    if (target.kind === "new-comment") {
      const { issue } = target;
      const output = await explained(address, () =>
        withTextFile(text, (file) =>
          runLinearAxi(["comments", "create", "--issue", issue, "--body-file", file], context),
        ),
      );
      const { id } = toonFields(output, "comment");
      return id === undefined ? `linear:${issue}/comments` : `linear:${issue}/comments/${id}`;
    }
    if (target.kind === "help" || target.kind === "search" || target.kind === "comments")
      throw new SourceError(`${address} is a list. Change one text at its own address.`, "refused");
    await explained(address, () => save(target, address, text, before, context));
  },
};

async function textOf(target: LinearText, context: SourceContext): Promise<string> {
  const { id } = target;
  if (target.kind === "comment") {
    const query = "query($id:String!){comment(id:$id){text:body}}";
    return (await queryLinear((data) => Value.Parse(commentSchema, data), query, { id }, context))
      .comment.text;
  }
  const texts =
    target.kind === "issue"
      ? (
          await queryLinear(
            (data) => Value.Parse(issueSchema, data),
            "query($id:String!){issue(id:$id){title text:description}}",
            { id },
            context,
          )
        ).issue
      : (
          await queryLinear(
            (data) => Value.Parse(documentSchema, data),
            "query($id:String!){document(id:$id){title text:content}}",
            { id },
            context,
          )
        ).document;
  return texts[target.part] ?? "";
}

async function save(
  target: LinearText,
  address: string,
  text: string,
  before: string | undefined,
  context: SourceContext,
): Promise<void> {
  if (target.kind !== "comment" && target.part === "text") {
    const [command, flag] =
      target.kind === "issue" ? ["issues", "--description-file"] : ["documents", "--content-file"];
    const current = before ?? (await textOf(target, context));
    // linear-axi compares this version with the saved text directly before it writes.
    const version = createHash("sha256").update(current).digest("hex").slice(0, 12);
    const check = current === "" ? [] : ["--text-version", version];
    await withTextFile(text, (file) =>
      runLinearAxi([command, "update", "--id", target.id, flag, file, ...check], context),
    );
    return;
  }
  // Linear has no version for these texts, so this check is as late as possible.
  if (before !== undefined && (await textOf(target, context)) !== before)
    throw new SourceError(`${address} changed after it was read.`, "changed");
  if (target.kind === "comment")
    await withTextFile(text, (file) =>
      runLinearAxi(["comments", "update", "--id", target.id, "--body-file", file], context),
    );
  else {
    const command = target.kind === "issue" ? "issues" : "documents";
    await runLinearAxi([command, "update", "--id", target.id, "--title", text.trimEnd()], context);
  }
}

async function comments(issue: string, context: SourceContext): Promise<string> {
  const found = await allPages(async (after) => {
    const answer = await queryLinear(
      (data) => Value.Parse(commentsSchema, data),
      COMMENTS,
      { id: issue, after },
      context,
    );
    return answer.issue.page;
  });
  const address = (id: string) => `linear:${issue}/comments/${id}`;
  return found
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map(({ id, body, createdAt, quotedText, user, botActor, externalUser, parent }) => {
      const author = user?.name ?? externalUser?.name ?? botActor?.name ?? "an unknown author";
      const answer = parent ? `, answer to ${address(parent.id)}` : "";
      const quote = quotedText ? `, on "${quotedText}"` : "";
      return `## ${address(id)} by ${author}, ${createdAt}${answer}${quote}\n\n${body}\n`;
    })
    .join("\n");
}

async function search(query: string, context: SourceContext): Promise<string> {
  const words = wordsOf(query);
  const has = (word: string) => ({ containsIgnoreCase: word });
  const issues = {
    and: words.map((word) => ({ or: [{ title: has(word) }, { description: has(word) }] })),
  };
  const talk = { and: [{ issue: { null: false } }, ...words.map((word) => ({ body: has(word) }))] };
  const [foundIssues, foundComments] = await Promise.all([
    allPages(async (after) => {
      const variables = { filter: issues, after };
      return (
        await queryLinear(
          (data) => Value.Parse(foundIssuesSchema, data),
          FOUND_ISSUES,
          variables,
          context,
        )
      ).page;
    }),
    allPages(async (after) => {
      const variables = { filter: talk, after };
      return (
        await queryLinear(
          (data) => Value.Parse(foundCommentsSchema, data),
          FOUND_COMMENTS,
          variables,
          context,
        )
      ).page;
    }),
  ]);
  return [
    ...foundIssues.map(
      ({ identifier, title, description }) =>
        addressLines(`linear:${identifier}/title`, title) +
        addressLines(`linear:${identifier}`, description ?? ""),
    ),
    ...foundComments.map(({ id, body, issue }) =>
      addressLines(`linear:${issue.identifier}/comments/${id}`, body),
    ),
  ].join("");
}

async function allPages<Node>(
  read: (after: string | null) => Promise<{
    nodes: Node[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  }>,
): Promise<Node[]> {
  const all: Node[] = [];
  let after: string | null = null;
  do {
    const { nodes, pageInfo } = await read(after);
    all.push(...nodes);
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    if (after !== null && all.length >= MAX_RESULTS)
      throw new Error(`More than ${MAX_RESULTS} texts match. Add words.`);
  } while (after !== null);
  return all;
}

/** Says what an error of Linear means for the address. */
async function explained<T>(address: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof LinearAxiError)) throw error;
    if (error.code === "NOT_FOUND")
      throw new SourceError(
        `${address} does not exist, or the account of linear-axi has no access to it.`,
        "refused",
      );
    if (error.effect === "not-applied" || error.code === "LINEAR_OPERATION_VALIDATION_FAILED")
      throw new SourceError(`${address}: ${error.message}`, "refused");
    if (error.code?.endsWith("AUTH_REQUIRED"))
      throw new SourceError(
        `${address}: linear-axi has no login. See linear-axi auth --help.`,
        "refused",
      );
    if (error.message.includes("changed after you read it"))
      throw new SourceError(`${address} changed after it was read.`, "changed");
    throw new Error(`${address}: ${error.message}`, { cause: error });
  }
}
