import { createContext, runInContext } from "node:vm";
import { describe, expect, test } from "vitest";

import { withEditFunction } from "#src/edit/edit-script.ts";
import type { EditReply, EditRequest } from "#src/edit/sandbox-edit.ts";

/** Runs a script as Codemode does, with the `edit` tool on files in memory. */
async function runScript(script: string, initial: Readonly<Record<string, string>>) {
  const files = new Map(Object.entries(initial));
  const notes: string[] = [];
  const tools = {
    edit(request: EditRequest): Promise<EditReply> {
      if ("open" in request)
        return Promise.resolve({
          opened: request.open.map((path) => ({
            path,
            text: files.get(path) ?? "",
            exists: files.has(path),
          })),
        });
      if ("workspaceEdit" in request) throw new Error("This test has no language server.");
      if (request.files.some(({ path, before }) => (files.get(path) ?? "") !== before))
        return Promise.resolve({ failed: { code: "STALE", message: "changed" } });
      for (const { path, after } of request.files) files.set(path, after);
      return Promise.resolve({ saved: true });
    },
  };
  const context = createContext({
    tools,
    text: (note: string) => notes.push(note),
    writeFile: (path: string, text: string) => files.set(path, text),
  });
  const source = `(async () => {${withEditFunction(script)}\n})()`;
  let error: Error | undefined;
  let value: unknown;
  try {
    value = await runInContext(source, context);
  } catch (thrown) {
    error = thrown as Error;
  }
  return { files: Object.fromEntries(files), notes, error, value };
}

describe("edit in a script", () => {
  test("saves the returned text and tells whether it changed", async () => {
    const { files, value, notes } = await runScript(
      `return [
        await edit("a", text => text.replace("one", "two")),
        await edit("a", text => text.replaceAll(/w/g, "W")),
        await edit("a", text => text),
      ];`,
      { a: "one" },
    );

    expect(files).toEqual({ a: "tWo" });
    expect(value).toEqual([true, true, false]);
    expect(notes).toHaveLength(1);
  });

  test("creates a file, also an empty one", async () => {
    const { files } = await runScript(
      `await edit("new", text => text + "x"); await edit("empty", () => "");`,
      {},
    );

    expect(files).toEqual({ new: "x", empty: "" });
  });

  test("accepts an async function that edits another file inside", async () => {
    const { files, error } = await runScript(
      `await edit("a", async a => { await edit("b", b => b.replace("x", "y")); return a.replace("x", "z"); });`,
      { a: "x", b: "x" },
    );

    expect(error).toBeUndefined();
    expect(files).toEqual({ a: "z", b: "y" });
  });

  test.each([
    ["returns nothing", `text => { text.replace("a", "b"); }`],
    ["throws", `() => { throw new Error("stop"); }`],
    ["replaces one of several places", `text => text.replace("same", "x")`],
    ["uses a replacement pattern as plain text", `text => text.replace("cost", "$$5")`],
  ])("writes nothing when the function %s", async (_case, change) => {
    const before = { a: "cost same same" };
    const { files, error } = await runScript(`await edit("a", ${change});`, before);

    expect(error).toBeDefined();
    expect(files).toEqual(before);
  });

  test("names each of the places when the text occurs several times", async () => {
    const { error } = await runScript(`await edit("a", text => text.replace("same", "x"));`, {
      a: "first same\nother\nsecond same\n",
    });

    expect(error?.message).toContain("1: first same");
    expect(error?.message).toContain("3: second same");
  });

  test("trusts regular expressions, functions and replaceAll", async () => {
    const { files, error } = await runScript(
      `await edit("a", text => text
        .replace(/a/, "b")
        .replace("cost", () => "$$5")
        .replace(/(x)/, "[$1]")
        .replaceAll("z", "y"));`,
      { a: "a a cost x x z z" },
    );

    expect(error).toBeUndefined();
    expect(files).toEqual({ a: "b a $$5 [x] x y y" });
  });

  test("does not judge replacements in other strings", async () => {
    const { files, error, notes } = await runScript(
      `await edit("a", text => text.split("\\n").map(line => line.replace("x", "y")).join("\\n"));`,
      { a: "x x\nz" },
    );

    expect(error).toBeUndefined();
    expect(notes).toEqual([]);
    expect(files).toEqual({ a: "y x\nz" });
  });

  test("saves the other replacements and reports the missing one with the similar line", async () => {
    const { files, notes } = await runScript(
      `await edit("a", text => text.replace("one", "1").replace("say \\"two words\\"", "2"));`,
      { a: "one\nsay \u201Ctwo\u00A0words\u201D\n" },
    );

    expect(files.a).toBe("1\nsay \u201Ctwo\u00A0words\u201D\n");
    expect(notes.join()).toContain("\\u201ctwo\\u00a0words\\u201d");
  });

  test("works also when it is called as a tool", async () => {
    const { files, error } = await runScript(
      `await tools.edit("a", text => text.replace("x", "y"));`,
      { a: "x" },
    );

    expect(error).toBeUndefined();
    expect(files).toEqual({ a: "y" });
  });

  test("changes several files together or not at all", async () => {
    const before = { a: "x", b: "y" };
    const swapped = await runScript(`await edit(["a", "b"], ([a, b]) => [b, a]);`, before);
    const incomplete = await runScript(`await edit(["a", "b"], ([a]) => [a + "!"]);`, before);

    expect(swapped.files).toEqual({ a: "y", b: "x" });
    expect(incomplete.error).toBeDefined();
    expect(incomplete.files).toEqual(before);
  });

  test("runs the function again on the text that someone else wrote", async () => {
    const { files, value } = await runScript(
      `let runs = 0;
      await edit("a", text => { if (++runs === 1) writeFile("a", "theirs x"); return text.replace("x", "y"); });
      return runs;`,
      { a: "x" },
    );

    expect(value).toBe(2);
    expect(files).toEqual({ a: "theirs y" });
  });

  test("gives up when the file changes every time", async () => {
    const { error, files } = await runScript(
      `let runs = 0;
      await edit("a", text => { writeFile("a", "x" + ++runs); return "mine"; });`,
      { a: "x" },
    );

    expect(error).toBeDefined();
    expect(files.a).toMatch(/^x\d+$/u);
  });

  test("needs changes when it gets no function", async () => {
    for (const change of ["null", "{ range: {} }", '"a"']) {
      const { error, files } = await runScript(`await edit(${change});`, { a: "x" });
      expect(error).toBeDefined();
      expect(files).toEqual({ a: "x" });
    }
    expect((await runScript("return await edit({ changes: {} });", {})).value).toBe(false);
  });
});

describe("the script around edit", () => {
  test("stays as it is without a call of edit", () => {
    for (const script of [
      `return "a".replace("a", "b");`,
      `await tools.edit({ path: "a" });`,
      `return "edit(1)";`,
      "edit( is not valid {",
    ])
      expect(withEditFunction(script)).toBe(script);
  });

  test("keeps its options line first and its line numbers", () => {
    const script = `// @options: {"timeout_ms": 1000}\nawait edit("a", text => text);\nfail();`;
    const lines = withEditFunction(script).split("\n");

    expect(lines[0]).toBe(`// @options: {"timeout_ms": 1000}`);
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("fail();");
  });

  test("keeps replacements outside edit working", async () => {
    const { value, error } = await runScript(
      `await edit("a", text => text + "!");
      return ["a a".replace("a", "b"), "a-b".replace(/(\\w)-(\\w)/, "$2-$1"), "aa".replaceAll("a", (m, at) => m + at), 'text.replace("a")'];`,
      { a: "x" },
    );

    expect(error).toBeUndefined();
    expect(value).toEqual(["b a", "b-a", "a0a1", 'text.replace("a")']);
  });
});
