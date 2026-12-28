import { createContext, runInContext } from "node:vm";
import { describe, expect, test } from "vitest";

import { withEditFunction } from "#src/edit/edit-script.ts";
import type { EditReply, EditRequest } from "#src/edit/sandbox-edit.ts";

/** Runs a script as Codemode does, with the `edit` tool on files in memory. */
async function runScript(script: string, initial: Readonly<Record<string, string>>) {
  const files = new Map(Object.entries(initial));
  const unchanged: string[] = [];
  const tools = {
    edit(request: EditRequest): Promise<EditReply | string> {
      const open = (path: string) => ({
        path,
        text: files.get(path) ?? "",
        exists: files.has(path),
      });
      if (request.path === "changed-by-a-hook") return Promise.resolve("Saved. And a note.");
      if ("open" in request) return Promise.resolve({ opened: request.open.map(open) });
      if ("write" in request) {
        if (request.path !== "task://new") return Promise.resolve({ opened: [open(request.path)] });
        files.set("task://T-1", request.write);
        return Promise.resolve({ saved: true, address: "task://T-1" });
      }
      if ("workspaceEdit" in request) throw new Error("This test has no language server.");
      if ("unchanged" in request) {
        unchanged.push(...request.unchanged);
        return Promise.resolve({ saved: true });
      }
      if (request.files.some(({ path, before }) => (files.get(path) ?? "") !== before))
        return Promise.resolve({ failed: "changed", stale: true });
      for (const { path, after } of request.files) files.set(path, after);
      return Promise.resolve({ saved: true });
    },
  };
  const context = createContext({
    tools,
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
  return { files: Object.fromEntries(files), unchanged, error, value };
}

describe("edit in a script", () => {
  test("saves the returned text and tells whether it changed", async () => {
    const { files, value, unchanged } = await runScript(
      `return [
        await edit("a", text => text.replace("one", "two")),
        await edit("a", text => text.replaceAll(/w/g, "W")),
        await edit("a", text => text),
      ];`,
      { a: "one" },
    );

    expect(files).toEqual({ a: "tWo" });
    expect(value).toEqual([true, true, false]);
    expect(unchanged).toEqual(["a"]);
  });

  test("write creates a file, also an empty one, and replaces all text", async () => {
    const { files, value, unchanged } = await runScript(
      `return [await write("new", "x"), await tools.write("empty", ""), await write("a", "b"), await write("a", "b")];`,
      { a: "old" },
    );

    expect(files).toEqual({ new: "x", empty: "", a: "b" });
    expect(value).toEqual([true, true, true, false]);
    expect(unchanged).toEqual(["a"]);
  });

  test("write to an address that creates something returns the new address", async () => {
    const { files, value } = await runScript(`return write("task://new", "text");`, {});

    expect(files).toEqual({ "task://T-1": "text" });
    expect(value).toBe("task://T-1");
  });

  test("an error shows the result that another extension changed", async () => {
    const { error } = await runScript(`await write("changed-by-a-hook", "x");`, {});

    expect(error?.message).toContain("Saved. And a note.");
  });

  test.each([`edit("typo", text => text + "x")`, `write("a")`, `write(["a"], "x")`])(
    "%s is an error and writes nothing",
    async (call) => {
      const { files, error } = await runScript(`await ${call};`, { a: "x" });

      expect(error).toBeDefined();
      expect(files).toEqual({ a: "x" });
    },
  );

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
  ])("writes nothing when the function %s", async (_case, change) => {
    const before = { a: "cost same same" };
    const { files, error } = await runScript(`await edit("a", ${change});`, before);

    expect(error).toBeDefined();
    expect(files).toEqual(before);
  });

  test("replace works as in every JavaScript", async () => {
    const { files, error, unchanged } = await runScript(
      `await edit("a", text => text.replace("same", "x").replace("cost", "[$&]").replace("absent", "y"));`,
      { a: "same same cost" },
    );

    expect(error).toBeUndefined();
    expect(files).toEqual({ a: "x same [cost]" });
    expect(unchanged).toEqual([]);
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
      `await tools.write({ path: "a", content: "x" });`,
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
});
