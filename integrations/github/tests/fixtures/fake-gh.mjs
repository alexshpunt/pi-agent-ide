#!/usr/bin/env node
// Answers `gh api` from a JSON file, with the real jq. FAKE_GH_STATE names the file:
// { texts: { [endpoint]: object | object[] }, search: object[], writeStatus?: number,
//   edits?: { [endpoint]: { afterReads: number, change: object } } }
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const file = process.env.FAKE_GH_STATE;
const state = JSON.parse(readFileSync(file, "utf8"));
const [command, ...rest] = process.argv.slice(2);
if (command !== "api") fail(`unknown command ${command}`);

const fields = {};
let endpoint = "";
let filter = ".";
let method;
let input;
let paginate = false;
while (rest.length > 0) {
  const argument = rest.shift();
  if (argument === "--jq") filter = rest.shift();
  else if (argument === "-X") method = rest.shift();
  else if (argument === "--paginate") paginate = true;
  else if (argument === "-f" || argument === "-F") {
    const [, name, value] = /^([^=]+)=(.*)$/su.exec(rest.shift());
    fields[name] = value;
  } else if (argument === "--input") {
    rest.shift();
    input = JSON.parse(readFileSync(0, "utf8"));
  } else endpoint = argument;
}
method ??= input === undefined ? "GET" : "POST";
const [path, query = ""] = endpoint.split("?");

if (path === "search/issues") {
  const words = fields.q.split(" ").filter((word) => !word.includes(":"));
  const found = state.search.filter(({ title, body }) =>
    words.every((word) => `${title}\n${body}`.includes(word)),
  );
  const start = (Number(fields.page) - 1) * Number(fields.per_page);
  print({
    total_count: found.length,
    incomplete_results: false,
    items: found.slice(start, start + Number(fields.per_page)),
  });
} else if (method === "GET") {
  const value = state.texts[path];
  if (value === undefined) fail("Not Found", 404);
  if (Array.isArray(value) && paginate) {
    const size = Number(new URLSearchParams(query).get("per_page"));
    for (let start = 0; start === 0 || start < value.length; start += size)
      print(value.slice(start, start + size));
  } else print(value);
  const edit = state.edits?.[path];
  if (edit !== undefined && (edit.afterReads -= 1) === 0) Object.assign(value, edit.change);
} else {
  if (state.writeStatus !== undefined) fail("Server Error", state.writeStatus);
  if (input.title === "")
    fail("Validation Failed", 422, [{ message: "title is too short (minimum is 1 character)" }]);
  if (state.texts[path] === undefined) fail("Not Found", 404);
  if (method === "POST") {
    const created = { id: 9000 + state.texts[path].length, user: { login: "agent" }, ...input };
    created.created_at = "2027-01-01T00:00:00Z";
    state.texts[path].push(created);
    state.texts[path.replace(/\/\d+\/comments$/u, `/comments/${created.id}`)] = created;
    print(created);
  } else print(Object.assign(state.texts[path], input, { id: 1 }));
}
writeFileSync(file, JSON.stringify(state));

function print(value) {
  const { stdout, stderr, status } = spawnSync("jq", ["-r", filter], {
    input: JSON.stringify(value),
    encoding: "utf8",
    maxBuffer: 2 ** 28,
  });
  if (status !== 0) fail(stderr);
  process.stdout.write(stdout);
}

function fail(message, status, errors) {
  if (status !== undefined) process.stdout.write(JSON.stringify({ message, errors }));
  process.stderr.write(`gh: ${message}${status === undefined ? "" : ` (HTTP ${status})`}\n`);
  process.exit(1);
}
