import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import type { TextSource } from "pi-agent-ide/api/source";
import { installFakeGitHub, type FakeGitHubState } from "./fake-github.ts";
import { parseGitHubAddress } from "#github/address.ts";
import { createGitHubSource } from "#github/source.ts";

afterEach(() => vi.unstubAllEnvs());

const REPOSITORY = "repos/acme/shop";
const found = (number: number, title: string, body: string | null, pull = false) => ({
  repository_url: `https://api.github.com/${REPOSITORY}`,
  number,
  title,
  body,
  ...(pull && { pull_request: {} }),
});

async function withGitHub(
  state: FakeGitHubState,
  work: (
    source: TextSource & Required<Pick<TextSource, "write">>,
    context: { cwd: string },
    text: (endpoint: string) => Promise<unknown>,
  ) => Promise<void>,
) {
  await using folder = await mkdtempDisposable(path.join(tmpdir(), "github-"));
  const cwd = folder.path;
  const { environment, text } = await installFakeGitHub(cwd, state);
  for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
  const { write, ...source } = createGitHubSource();
  if (write === undefined) throw new Error("GitHub texts can be written.");
  await work({ ...source, write }, { cwd }, text);
}

test.each([
  ["github:acme/shop/issues/7", { endpoint: `${REPOSITORY}/issues/7`, part: "body" }],
  ["github:acme/shop#7", { endpoint: `${REPOSITORY}/issues/7`, part: "body" }],
  ["github:acme/shop/pull/7/title", { endpoint: `${REPOSITORY}/issues/7`, part: "title" }],
  ["github:acme/shop/issues/comments/5", { endpoint: `${REPOSITORY}/issues/comments/5` }],
  ["github:acme/shop/pulls/comments/5", { endpoint: `${REPOSITORY}/pulls/comments/5` }],
  [
    "github:acme/shop/pull/7/reviews/5",
    { endpoint: `${REPOSITORY}/pulls/7/reviews/5`, method: "PUT" },
  ],
  ["github:acme/shop/pull/7/comments", { kind: "comments", number: 7 }],
  ["github:acme/shop?query=two%20words", { kind: "search", query: "two words repo:acme/shop" }],
  ["github:acme/shop?query=100% sure", { kind: "search", query: "100% sure repo:acme/shop" }],
  ["github:?query=is:open bug", { kind: "search", query: "is:open bug" }],
])("%s has one meaning", (address, meaning) => {
  expect(parseGitHubAddress(address)).toMatchObject(meaning);
});

test.each([
  "github:acme",
  "github:acme/shop",
  "github:acme/shop/issue/7",
  "github:acme/shop?query=",
])("%s is refused with a correct form", (address) => {
  expect(() => parseGitHubAddress(address)).toThrow("github:owner/repo");
});

test("a search reads all pages and gives each line with its address", async () => {
  const many = Array.from({ length: 150 }, (_, index) =>
    found(index + 1, `Cache ${index + 1}`, index === 149 ? "first\r\nlast\r\n" : null, true),
  );
  await withGitHub(
    { search: [found(900, "Cache is old", "one\n\nthree"), ...many] },
    async (source, context) => {
      const lines = (await source.read("github:acme/shop?query=Cache", context)).split("\n");
      expect(lines.slice(0, 5)).toEqual([
        "github:acme/shop/issues/900/title:1:Cache is old",
        "github:acme/shop/issues/900:1:one",
        "github:acme/shop/issues/900:2:",
        "github:acme/shop/issues/900:3:three",
        "github:acme/shop/pull/1/title:1:Cache 1",
      ]);
      expect(lines.slice(-4)).toEqual([
        "github:acme/shop/pull/150/title:1:Cache 150",
        "github:acme/shop/pull/150:1:first",
        "github:acme/shop/pull/150:2:last",
        "",
      ]);
      expect(await source.read("github:acme/shop?query=absent", context)).toBe("");
    },
  );
});

test("a search that GitHub would cut fails", async () => {
  const search = Array.from({ length: 1001 }, (_, index) => found(index, "Cache", null));
  await withGitHub({ search }, async (source, context) => {
    await expect(source.read("github:acme/shop?query=Cache", context)).rejects.toThrow("1001");
  });
});

test("the comments of a pull request come in one list, and each address opens its text", async () => {
  const note = {
    id: 11,
    user: { login: "ann" },
    created_at: "2026-01-03T00:00:00Z",
    body: "Third",
  };
  const line = { id: 12, user: null, created_at: "2026-01-02T00:00:00Z", body: "Second" };
  const review = { id: 13, user: { login: "bob" }, submitted_at: "2026-01-01T00:00:00Z" };
  const texts = {
    [`${REPOSITORY}/issues/7`]: { title: "Fix", body: null, pull_request: {} },
    [`${REPOSITORY}/issues/7/comments`]: [note],
    [`${REPOSITORY}/issues/comments/11`]: note,
    [`${REPOSITORY}/pulls/7/comments`]: [{ ...line, path: "src/a.ts", line: 4 }],
    [`${REPOSITORY}/pulls/comments/12`]: line,
    [`${REPOSITORY}/pulls/7/reviews`]: [
      { ...review, body: "First", state: "APPROVED" },
      { ...review, id: 14, body: "", state: "COMMENTED" },
    ],
    [`${REPOSITORY}/pulls/7/reviews/13`]: { body: "First" },
  };
  await withGitHub({ texts }, async (source, context) => {
    expect(await source.read("github:acme/shop/pull/7", context)).toBe("");
    const list = await source.read("github:acme/shop/pull/7/comments", context);
    const addresses = [...list.matchAll(/^## (github:\S+)/gmu)].map((match) => match[1] ?? "");
    expect(list).toContain("src/a.ts:4");
    const opened = await Promise.all(addresses.map((address) => source.read(address, context)));
    expect(opened).toEqual(["First", "Second", "Third"]);
  });
});

test("a write creates a comment and gives its address", async () => {
  const texts = { [`${REPOSITORY}/issues/7/comments`]: [] };
  await withGitHub({ texts }, async (source, context) => {
    const address = "github:acme/shop/issues/7/comments/new";
    const created = await source.write(address, "Hello\n", undefined, context);
    expect(await source.read(String(created), context)).toBe("Hello\n");
  });
});

test("a write changes one part and refuses a text that is not the current one", async () => {
  const endpoint = `${REPOSITORY}/issues/7`;
  const address = "github:acme/shop/issues/7";
  await withGitHub(
    { texts: { [endpoint]: { title: "Old", body: "text" } } },
    async (source, context, text) => {
      await source.write(`${address}/title`, "New", "Old", context);
      await expect(source.write(address, "mine", "older text", context)).rejects.toMatchObject({
        reason: "changed",
      });
      expect(await text(endpoint)).toMatchObject({ title: "New", body: "text" });
    },
  );
});

test("a refused request is known to change nothing, and a server error is not", async () => {
  const texts = { [`${REPOSITORY}/issues/7`]: { title: "Old", body: "text" } };
  const title = "github:acme/shop/issues/7/title";
  await withGitHub({ texts }, async (source, context) => {
    const refused = { reason: "refused" };
    await expect(source.read("github:acme/shop/issues/8", context)).rejects.toMatchObject(refused);
    await expect(source.write(title, "", undefined, context)).rejects.toMatchObject(refused);
    await expect(source.write(title, "", undefined, context)).rejects.toThrow("too short");
  });
  await withGitHub({ texts, writeStatus: 502 }, async (source, context) => {
    const failed = source.write(title, "New", undefined, context);
    await expect(failed).rejects.not.toHaveProperty("reason");
    await expect(failed).rejects.toThrow("502");
  });
});
