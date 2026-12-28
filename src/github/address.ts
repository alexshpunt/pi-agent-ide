import { SourceError } from "#src/api/source.ts";

export interface Repository {
  readonly owner: string;
  readonly repo: string;
}

/** One text that GitHub stores, with the request that reads and changes it. */
export interface GitHubText {
  readonly endpoint: string;
  readonly method: "PATCH" | "PUT";
  readonly part: "body" | "title";
}

export type GitHubAddress =
  | { readonly kind: "help" }
  | { readonly kind: "search"; readonly query: string }
  | ({ readonly kind: "comments" | "new-comment"; readonly number: number } & Repository)
  | ({ readonly kind: "text" } & GitHubText);

const FORMS =
  "Use github:owner/repo/issues/12, github:owner/repo/pull/12, one of them with /title, /comments or /comments/new, or github:owner/repo?query=words.";

const repositoryForm = /^github:([\w.-]+)\/([\w.-]+)(.*)$/su;
const issueForm = /^(?:#|\/(?:issues|pull|pulls)\/)(\d+)(?:\/(title|comments|comments\/new))?$/u;
const commentForm = /^\/(issues|pulls)\/comments\/(\d+)$/u;
const reviewForm = /^\/(?:pull|pulls)\/(\d+)\/reviews\/(\d+)$/u;

/** What an address means. The paths are the ones of github.com and of the REST API. */
export function parseGitHubAddress(address: string): GitHubAddress {
  if (address === "github:") return { kind: "help" };
  const everywhere = queryOf(address.slice("github:".length));
  if (everywhere !== undefined) return { kind: "search", query: everywhere };

  const [, owner = "", repo = "", rest = ""] = repositoryForm.exec(address) ?? [];
  if (owner === "")
    throw new SourceError(`${address} is not an address of GitHub. ${FORMS}`, "refused");
  const query = queryOf(rest);
  if (query !== undefined) return { kind: "search", query: `${query} repo:${owner}/${repo}` };

  const root = `repos/${owner}/${repo}`;
  const issue = issueForm.exec(rest);
  if (issue !== null) {
    const number = Number(issue[1]);
    if (issue[2] === "comments") return { kind: "comments", owner, repo, number };
    if (issue[2] === "comments/new") return { kind: "new-comment", owner, repo, number };
    const part = issue[2] === "title" ? "title" : "body";
    // A pull request is an issue too, and its title and body are the ones of the issue.
    return { kind: "text", endpoint: `${root}/issues/${number}`, method: "PATCH", part };
  }
  const comment = commentForm.exec(rest);
  if (comment !== null) {
    const endpoint = `${root}/${comment[1]}/comments/${comment[2]}`;
    return { kind: "text", endpoint, method: "PATCH", part: "body" };
  }
  const review = reviewForm.exec(rest);
  if (review !== null) {
    const endpoint = `${root}/pulls/${review[1]}/reviews/${review[2]}`;
    return { kind: "text", endpoint, method: "PUT", part: "body" };
  }
  throw new SourceError(`${address} is not an address of GitHub. ${FORMS}`, "refused");
}

function queryOf(rest: string): string | undefined {
  if (!rest.startsWith("?query=")) return undefined;
  const written = rest.slice("?query=".length);
  let query = written;
  try {
    query = decodeURIComponent(written);
  } catch {
    // Ordinary text with a percent sign.
  }
  if (query.trim() === "") throw new SourceError(`The query is empty. ${FORMS}`, "refused");
  return query.trim();
}
