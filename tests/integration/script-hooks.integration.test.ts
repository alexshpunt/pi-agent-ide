import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "vitest";

import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";
import { runScripts } from "#integration/support/run-script.ts";

test("hooks of the user stop reads and edits of a script and add their own remarks", async () => {
  await withTempWorkspace(async (cwd) => {
    const { run, outputs } = await runScripts({
      testFile: import.meta.filename,
      cwd,
      disabled: ["ide.lsp", "ide.lint", "ide.formatter"],
      extensions: ["tests/integration/support/hooks-extension.ts"],
      files: { "a.txt": "one\n", "locked.txt": "secret\n", "broken.txt": "same\n" },
      scripts: [
        `for (const work of [
  () => read("locked.txt"),
  () => read("broken.txt"),
  () => edit("locked.txt", () => "changed\\n"),
  () => edit(["a.txt", "locked.txt"], () => ["both\\n", "both\\n"]),
  () => write("locked-new.txt", "new\\n"),
]) await work().then(value => text("DONE " + value), error => text("STOP " + error.message));
await edit("a.txt", text => text.replace("one", "two"));
return await read("a.txt");`,
      ],
    });
    const output = outputs[0] ?? "";
    expect(output.match(/^STOP /gmu), output).toHaveLength(5);
    expect(output).not.toContain("DONE");
    expect(output).not.toContain("secret");
    expect(output).toContain("fixture read lock");
    expect(output).toContain("fixture edit lock");
    const files = ["a.txt", "locked.txt", "broken.txt"];
    expect(await Promise.all(files.map((file) => readFile(path.join(cwd, file), "utf8")))).toEqual([
      "two\n",
      "secret\n",
      "same\n",
    ]);
    await expect(readFile(path.join(cwd, "locked-new.txt"))).rejects.toThrow("ENOENT");
    const log = await readFile(path.join(cwd, "hooks.log"), "utf8");
    expect(log).toContain('edit a.txt ["one\\n","two\\n"]');
    expect(log).toContain("read a.txt");
    expect(log).not.toMatch(/^edit (locked|broken)/mu);
    expect(JSON.stringify(run.providerRequests.at(-1)?.messages)).toContain(
      "fixture feedback for a.txt",
    );
  });
}, 120_000);
