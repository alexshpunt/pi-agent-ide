import { Type } from "typebox";
import { Value } from "typebox/value";

import { SourceError, type SourceContext, type TextSource } from "#src/api/source.ts";
import { parseGitHubAddress, type GitHubText, type Repository } from "./address.ts";
import { GhError, runGh, type RunGh } from "./gh.ts";

const HELP = `github: gives the text of issues, pull requests and comments. gh does the work.

github:owner/repo/issues/12             the description of an issue
github:owner/repo/pull/12               the description of a pull request
github:owner/repo/issues/12/title       its title
github:owner/repo/issues/12/comments    all its comments and reviews, each one with its address
github:owner/repo/issues/12/comments/new  write a new comment here
github:owner/repo?query=words           all issues and pull requests with the words, as address:line:text

read, edit and write work with the texts. A search also finds words in comments, but it shows only
titles and descriptions: read the /comments of a result without the word. The query can have qualifiers of GitHub, such as is:open.
Everything else is a command: gh issue create, gh pr merge, gh issue edit --add-label.
`;

const PAGE = 100;
/** GitHub gives no more results of one search. */
const MAX_RESULTS = 1000;

const author = Type.Union([Type.Object({ login: Type.String() }), Type.Null()]);
const nullableText = Type.Union([Type.String(), Type.Null()]);
const textSchema = Type.Object({ text: nullableText });
const kindSchema = Type.Object({ pull: Type.Boolean() });
const createdSchema = Type.Object({ id: Type.Integer() });
const commentSchema = Type.Object({
  id: Type.Integer(),
  user: author,
  at: nullableText,
  body: nullableText,
  path: Type.Optional(nullableText),
  line: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  state: Type.Optional(nullableText),
});
const searchSchema = Type.Object({
  total: Type.Integer(),
  incomplete: Type.Boolean(),
  items: Type.Array(
    Type.Object({
      repository: Type.String(),
      number: Type.Integer(),
      title: Type.String(),
      body: nullableText,
      pull: Type.Boolean(),
    }),
  ),
});

const KIND = "{pull: (.pull_request != null)}";
const COMMENT =
  ".[] | {id, user: (.user | if . then {login} else null end), at: (.created_at // .submitted_at), body, path, line, state}";
const RESULTS =
  '{total: .total_count, incomplete: .incomplete_results, items: [.items[] | {repository: (.repository_url | sub(".*/repos/"; "")), number, title, body, pull: (.pull_request != null)}]}';

export function createGitHubSource(gh: RunGh = runGh): TextSource {
  /** The JSON values that `jq` prints, one on each line. */
  const request = async <T>(
    parse: (value: unknown) => T,
    jq: string,
    args: readonly string[],
    context: SourceContext,
    fields?: Readonly<Record<string, string>>,
  ): Promise<T[]> => {
    const output = await gh(
      {
        args: ["api", ...args, "--jq", `${jq} | @json`, ...(fields ? ["--input", "-"] : [])],
        ...(fields !== undefined && { input: JSON.stringify(fields) }),
      },
      context,
    );
    return output
      .split("\n")
      .filter(Boolean)
      .map((line) => parse(JSON.parse(line)));
  };
  const single = async <T>(...call: Parameters<typeof request<T>>): Promise<T> => {
    const [value] = await request(...call);
    if (value === undefined) throw new Error("gh gave no answer.");
    return value;
  };

  const textOf = async (text: GitHubText, context: SourceContext): Promise<string> =>
    (
      await single(
        (value) => Value.Parse(textSchema, value),
        `{text: .${text.part}}`,
        [text.endpoint],
        context,
      )
    ).text ?? "";

  const comments = async (
    { owner, repo }: Repository,
    number: number,
    context: SourceContext,
  ): Promise<string> => {
    const root = `repos/${owner}/${repo}`;
    const list = async (path: string, address: string) => {
      const args = [`${root}/${path}?per_page=${PAGE}`, "--paginate"];
      return (
        await request((value) => Value.Parse(commentSchema, value), COMMENT, args, context)
      ).map((comment) => ({
        ...comment,
        address: `github:${owner}/${repo}/${address}/${comment.id}`,
      }));
    };
    const [issue, talk] = await Promise.all([
      single(
        (value) => Value.Parse(kindSchema, value),
        KIND,
        [`${root}/issues/${number}`],
        context,
      ),
      list(`issues/${number}/comments`, "issues/comments"),
    ]);
    const review = issue.pull
      ? await Promise.all([
          list(`pulls/${number}/comments`, "pulls/comments"),
          list(`pulls/${number}/reviews`, `pulls/${number}/reviews`),
        ])
      : [];
    return [...talk, ...review.flat()]
      .filter(({ body, state }) => body || (state && state !== "COMMENTED"))
      .toSorted((a, b) => (a.at ?? "").localeCompare(b.at ?? ""))
      .map(({ address, user, at, path, line, state, body }) => {
        const where = path ? `, on ${path}${line ? `:${line}` : ""}` : "";
        const head = `## ${address} by ${user?.login ?? "a deleted user"}, ${at ?? "not sent"}${where}`;
        return `${head}${state ? `, ${state}` : ""}\n\n${body ?? ""}\n`;
      })
      .join("\n");
  };

  const search = async (query: string, context: SourceContext): Promise<string> => {
    const lines: string[] = [];
    for (let page = 1, pages = 1; page <= pages; page += 1) {
      const args = ["-X", "GET", "search/issues", "-f", `q=${query}`];
      const found = await single(
        (value) => Value.Parse(searchSchema, value),
        RESULTS,
        [...args, "-F", `per_page=${PAGE}`, "-F", `page=${page}`],
        context,
      );
      if (found.total > MAX_RESULTS)
        throw new Error(
          `${found.total} issues and pull requests match, and GitHub gives only ${MAX_RESULTS}. Add words, or qualifiers such as is:issue, is:open or created:>2026-01-01.`,
        );
      if (found.incomplete)
        throw new Error("GitHub stopped this search before its end. Use a narrower query.");
      pages = Math.ceil(found.total / PAGE);
      for (const { repository, number, title, body, pull } of found.items) {
        const address = `github:${repository}/${pull ? "pull" : "issues"}/${number}`;
        lines.push(`${address}/title:1:${title}\n`);
        if (body)
          for (const [index, line] of body
            .replace(/\r?\n$/u, "")
            .split(/\r?\n/u)
            .entries())
            lines.push(`${address}:${index + 1}:${line}\n`);
      }
    }
    return lines.join("");
  };

  return {
    scheme: "github:",
    example: "github:owner/repo/issues/12",
    async read(address, context) {
      const target = parseGitHubAddress(address);
      if (target.kind === "help") return HELP;
      // Nothing is there yet. A write to it creates the comment.
      if (target.kind === "new-comment") return "";
      return explained(address, () => {
        if (target.kind === "search") return search(target.query, context);
        if (target.kind === "text") return textOf(target, context);
        return comments(target, target.number, context);
      });
    },
    async write(address, text, before, context) {
      const target = parseGitHubAddress(address);
      if (target.kind === "new-comment") {
        const { owner, repo, number } = target;
        const endpoint = `repos/${owner}/${repo}/issues/${number}/comments`;
        const { id } = await explained(address, () =>
          single((value) => Value.Parse(createdSchema, value), "{id}", [endpoint], context, {
            body: text,
          }),
        );
        return `github:${owner}/${repo}/issues/comments/${id}`;
      }
      if (target.kind !== "text")
        throw new SourceError(
          `${address} is a list. Change one text at its own address.`,
          "refused",
        );
      return explained(address, async () => {
        // GitHub has no version for a text, so this check is as late as possible.
        if (before !== undefined && (await textOf(target, context)) !== before)
          throw new SourceError(`${address} changed after it was read.`, "changed");
        const args = ["-X", target.method, target.endpoint];
        await request((value) => value, "{id}", args, context, { [target.part]: text });
      });
    },
  };
}

/** Says what a status of GitHub means for the address. */
async function explained<T>(address: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof GhError) || error.status === undefined) throw error;
    const message =
      error.status === 404
        ? `${address} does not exist, or the login of gh has no access to it.`
        : `${address}: ${error.message}`;
    // GitHub saves nothing when it refuses a request.
    if (error.status < 500) throw new SourceError(message, "refused");
    throw error;
  }
}
