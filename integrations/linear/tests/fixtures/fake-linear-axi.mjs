#!/usr/bin/env node
// Answers the calls of the `linear:` source from a JSON file that FAKE_LINEAR_STATE names:
// { texts: { [id]: { title, text, comments?: { id, body, parent? }[] } },
//   edits?: { [id]: { afterReads: number, text: string } } }
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const file = process.env.FAKE_LINEAR_STATE;
const state = JSON.parse(readFileSync(file, "utf8"));
const [group, action, ...rest] = process.argv.slice(2);
const flags = {};
while (rest.length > 0) flags[rest.shift().slice(2)] = rest.shift();
const content = (flag) => readFileSync(flags[flag], "utf8");
const comments = Object.entries(state.texts).flatMap(([issue, { comments: list = [] }]) =>
  list.map((comment) => ({ issue: { identifier: issue }, comment })),
);

if (group === "api") {
  const { query, variables } = JSON.parse(content("input-file"));
  const data = answer(query, variables);
  print({ graphql: data ? { ok: true, data } : notFound() });
} else if (group === "comments") {
  const body = content("body-file");
  if (action === "create") {
    const list = (textOf(flags.issue).comments ??= []);
    const id = `00000000-0000-4000-8000-${String(list.length + 1).padStart(12, "0")}`;
    list.push({ id, body });
    process.stdout.write(`comment:\n  id: ${id}\n  body: ${JSON.stringify(body)}\n`);
  } else comments.find(({ comment }) => comment.id === flags.id).comment.body = body;
} else {
  const saved = textOf(flags.id);
  const flag = group === "issues" ? "description-file" : "content-file";
  if (flags.title === "")
    fail("LINEAR_OPERATION_VALIDATION_FAILED", "Linear rejected the request as invalid.");
  if (flags.title !== undefined) saved.title = flags.title;
  if (flags[flag] !== undefined) {
    const version = createHash("sha256").update(saved.text).digest("hex").slice(0, 12);
    if (saved.text !== "" && flags["text-version"] !== version)
      fail(`"The text changed after you read it. Nothing was saved"`, "Read it again");
    saved.text = content(flag);
  }
}
writeFileSync(file, JSON.stringify(state));

function answer(query, { id, filter, after }) {
  if (id !== undefined) {
    const comment = comments.find((entry) => entry.comment.id === id)?.comment;
    if (query.includes("comment(id")) return comment && { comment: { text: comment.body } };
    const saved = state.texts[id];
    if (saved === undefined) return undefined;
    if (query.includes("page:comments"))
      return { issue: { page: page((saved.comments ?? []).map(withAuthor), after) } };
    const found = { title: saved.title, text: saved.text };
    const edit = state.edits?.[id];
    if (edit !== undefined && (edit.afterReads -= 1) === 0) saved.text = edit.text;
    return query.includes("document(id") ? { document: found } : { issue: found };
  }
  if (query.includes("page:comments"))
    return {
      page: page(
        comments
          .filter(({ comment }) => matches(filter, comment))
          .map(({ issue, comment }) => ({ ...comment, issue })),
        after,
      ),
    };
  const issues = Object.entries(state.texts)
    .filter(([name]) => name.includes("-"))
    .map(([identifier, { title, text }]) => ({ identifier, title, description: text || null }));
  return {
    page: page(
      issues.filter((issue) => matches(filter, issue)),
      after,
    ),
  };
}

/** The parts of Linear's filter that the source uses. */
function matches(filter, value) {
  if (filter.and) return filter.and.every((part) => matches(part, value));
  if (filter.or) return filter.or.some((part) => matches(part, value));
  return Object.entries(filter).every(
    ([name, { containsIgnoreCase: word }]) =>
      word === undefined || value[name]?.toLowerCase().includes(word.toLowerCase()),
  );
}

function page(nodes, after) {
  const start = Number(after ?? 0);
  const next = start + 50;
  return {
    nodes: nodes.slice(start, next),
    pageInfo: { hasNextPage: next < nodes.length, endCursor: String(next) },
  };
}

function withAuthor({ id, body, parent = null }, index) {
  const createdAt = new Date(Date.UTC(2027, 0, 1, 0, index)).toISOString();
  const nobody = { quotedText: null, botActor: null, externalUser: null };
  return { id, body, parent, createdAt, user: { name: "agent" }, ...nobody };
}

function textOf(id) {
  return state.texts[id] ?? fail(`"issue not found: ${id}"\ncode: NOT_FOUND`, "Search for it");
}

function notFound() {
  const errors = [{ message: "Entity not found: Issue" }];
  return { ok: false, error: "LINEAR_GRAPHQL_FAILED", errors };
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(error, help) {
  process.stdout.write(`error: ${error}\nhelp[1]:\n  ${help}\n`);
  process.exit(1);
}
