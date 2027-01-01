import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import { installFakeLinear, type FakeLinearState } from "./fake-linear.ts";
import { parseLinearAddress } from "#linear/address.ts";
import { linearSource } from "#linear/source.ts";

afterEach(() => vi.unstubAllEnvs());

const UUID = "11111111-2222-4333-8444-555555555555";

async function withLinear(
  state: FakeLinearState,
  work: (
    write: NonNullable<typeof linearSource.write>,
    context: { cwd: string },
    text: Awaited<ReturnType<typeof installFakeLinear>>["text"],
  ) => Promise<void>,
) {
  await using folder = await mkdtempDisposable(path.join(tmpdir(), "linear-"));
  const cwd = folder.path;
  const { environment, text } = await installFakeLinear(cwd, state);
  for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
  const { write } = linearSource;
  if (write === undefined) throw new Error("Linear texts can be written.");
  await work(write, { cwd }, text);
}

test.each([
  ["linear:ENG-7", { kind: "issue", id: "ENG-7", part: "text" }],
  ["linear:eng-7/title", { kind: "issue", id: "ENG-7", part: "title" }],
  ["linear:ENG-7/comments", { kind: "comments", issue: "ENG-7" }],
  ["linear:ENG-7/comments/new", { kind: "new-comment", issue: "ENG-7" }],
  [`linear:ENG-7/comments/${UUID}`, { kind: "comment", id: UUID }],
  ["linear:document/0123456789ab", { kind: "document", id: "0123456789ab", part: "text" }],
  ["linear:document/my-plan-0123456789ab/title", { id: "0123456789ab", part: "title" }],
  [`linear:document/${UUID}`, { kind: "document", id: UUID }],
  ["linear:?query=two%20words", { kind: "search", query: "two words" }],
])("%s has one meaning", (address, meaning) => {
  expect(parseLinearAddress(address)).toMatchObject(meaning);
});

test.each(["linear:shop", "linear:ENG-7/state", "linear:document/plan", "linear:?query="])(
  "%s is refused with a correct form",
  (address) => {
    expect(() => parseLinearAddress(address)).toThrow("linear:ABC-1");
  },
);

test("a search reads all pages and finds each word in an issue or in a comment", async () => {
  const many: Record<string, { title: string; text: string }> = {};
  for (let index = 0; index < 60; index += 1)
    many[`ENG-${index + 100}`] = { title: "Cache", text: "old" };
  const comment = { id: UUID, body: "The OLD cache\nis here" };
  await withLinear(
    {
      texts: {
        "ENG-1": { title: "Old cache", text: "one\n\nthree\n" },
        "ENG-2": { title: "Cache", text: "new", comments: [comment] },
        ...many,
      },
    },
    async (_write, context) => {
      const lines = (await linearSource.read("linear:?query=cache%20old", context)).split("\n");
      expect(lines.slice(0, 4)).toEqual([
        "linear:ENG-1/title:1:Old cache",
        "linear:ENG-1:1:one",
        "linear:ENG-1:2:",
        "linear:ENG-1:3:three",
      ]);
      expect(lines.slice(-4)).toEqual([
        "linear:ENG-159:1:old",
        `linear:ENG-2/comments/${UUID}:1:The OLD cache`,
        `linear:ENG-2/comments/${UUID}:2:is here`,
        "",
      ]);
      expect(lines).toHaveLength(4 + 120 + 3);
    },
  );
});

test("a change of another person stops each kind of write", async () => {
  const comments = [{ id: UUID, body: "theirs" }];
  await withLinear(
    { texts: { "ENG-1": { title: "theirs", text: "theirs", comments } } },
    async (write, context, text) => {
      for (const part of ["", "/title", `/comments/${UUID}`])
        await expect(write(`linear:ENG-1${part}`, "mine", "old", context)).rejects.toHaveProperty(
          "reason",
          "changed",
        );
      expect(await text("ENG-1")).toEqual({ title: "theirs", text: "theirs", comments });
    },
  );
});

test("a write without a known text replaces the current one", async () => {
  await withLinear(
    { texts: { "ENG-1": { title: "Old", text: "old" }, "0123456789ab": { title: "D", text: "" } } },
    async (write, context, text) => {
      await write("linear:ENG-1", "new", undefined, context);
      await write("linear:ENG-1/title", "New\n", undefined, context);
      await write("linear:document/0123456789ab", "content", undefined, context);
      expect(await text("ENG-1")).toEqual({ title: "New", text: "new" });
      expect(await text("0123456789ab")).toEqual({ title: "D", text: "content" });
    },
  );
});

test.skipIf(process.platform === "win32")("the program can be a command of circus", async () => {
  await using folder = await mkdtempDisposable(path.join(tmpdir(), "linear-"));
  const cwd = folder.path;
  const answer = {
    graphql: { ok: true, data: { issue: { title: "A", text: "from $1" } } },
  };
  // `$1` is the first word after `circus`.
  const program = `#!/bin/sh\necho "${JSON.stringify(answer).replaceAll('"', '\\"')}"\n`;
  await writeFile(path.join(cwd, "circus"), program, { mode: 0o755 });
  vi.stubEnv("PATH", cwd);
  expect(await linearSource.read("linear:ENG-1", { cwd })).toContain("from linear");
});

test("a missing program says how to install it", async () => {
  await using folder = await mkdtempDisposable(path.join(tmpdir(), "linear-"));
  const cwd = folder.path;
  vi.stubEnv("PATH", cwd);
  await expect(linearSource.read("linear:ENG-1", { cwd })).rejects.toThrow("linear-axi");
});
