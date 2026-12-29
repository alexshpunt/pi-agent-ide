import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import { withTempWorkspace } from "#integration/support/pi-runtime/fixtures.ts";

/** Runs one Codemode script in a workspace with these files. */
async function runScript(cwd: string, script: string, files: Readonly<Record<string, string>>) {
  await mkdir(path.join(cwd, ".pi/pi-agent-ide"), { recursive: true });
  await writeFile(
    path.join(cwd, ".pi/pi-agent-ide/extensions.json"),
    JSON.stringify({ disabled: ["ide.lsp", "ide.lint", "ide.formatter"] }),
  );
  for (const [file, content] of Object.entries(files))
    await writeFile(path.join(cwd, file), content);
  const run = await new PiIntegrationTest({
    testName: "codemode-edit-function",
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    rawMode: false,
    isolateUserResources: true,
    extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
    tools: ["read", "bash", "edit", "codemode"],
    timeoutMs: 60_000,
    conversation: [
      assistantMessage([toolCall({ id: "edit", name: "codemode", arguments: { code: script } })], {
        stopReason: "toolUse",
      }),
      assistantMessage([text("Done.")]),
    ],
  }).run("Edit the files");
  return { run, output: getToolResultText(run, "edit"), result: getToolExecution(run, "edit") };
}

const read = (cwd: string, file: string) => readFile(path.join(cwd, file), "utf8");

test("edit saves the text that the script function returns", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await edit("a.txt", text => text.replace("beta", "BETA"));
await write("new/b.txt", "created\\n");
await edit(["a.txt", "windows.txt"], ([a, b]) => [a + b, b.replace("one\\ntwo", "1\\n2")]);
return (await tools.bash({ command: "cat a.txt" })).output;`,
      { "a.txt": "alpha\nbeta\n", "windows.txt": "\uFEFFone\r\ntwo\r\n" },
    );

    expect(result.isError, output).toBe(false);
    expect(await read(cwd, "a.txt"), output).toBe("alpha\nBETA\none\ntwo\n");
    expect(await read(cwd, "new/b.txt")).toBe("created\n");
    expect(await read(cwd, "windows.txt")).toBe("\uFEFF1\r\n2\r\n");
    // One line for each file, however often the script changed it.
    expect(output.split("\n").filter((line) => line.includes(" saved, "))).toEqual([
      "a.txt:2 saved, +3 -1",
      "new/b.txt saved, +1",
      "windows.txt:1 saved, +2 -2",
    ]);
  });
}, 90_000);

test("edit writes nothing when the function fails or the file does not exist", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `const errors = [];
const attempt = async change => { try { await edit("a.txt", change); } catch (error) { errors.push(error.message); } };
await attempt(text => { throw new Error("own error"); });
await attempt(text => { text.replace("last", "LAST"); });
await attempt(text => text.replace("absent", "x"));
try { await edit("typo.txt", text => text + "x"); } catch (error) { errors.push(error.message); }
return errors.length;`,
      { "a.txt": "same\nsame\nlast\n" },
    );

    expect(result.isError, output).toBe(false);
    expect(await read(cwd, "a.txt")).toBe("same\nsame\nlast\n");
    // A text that does not occur is a note, not an exception.
    expect(output).toMatch(/^3$/mu);
    expect(output).toContain("a.txt: nothing changed");
    await expect(read(cwd, "typo.txt")).rejects.toThrow("ENOENT");
  });
}, 90_000);

test("edit runs the function again when the file changed meanwhile", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `let runs = 0;
await edit("a.txt", async text => {
  runs += 1;
  if (runs === 1) await tools.bash({ command: "printf 'theirs\\nmine\\n' > a.txt" });
  return text.replace("mine", "MINE");
});
return "runs: " + runs;`,
      { "a.txt": "mine\n" },
    );

    expect(result.isError, output).toBe(false);
    expect(output).toContain("runs: 2");
    expect(await read(cwd, "a.txt")).toBe("theirs\nMINE\n");
  });
}, 90_000);

test("a function that ignores the text does not discard changes that the agent has not seen", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await tools.read({ path: "a.txt" });
await tools.bash({ command: "echo theirs >> a.txt" });
await write("a.txt", "new\\n");`,
      { "a.txt": "mine\n" },
    );

    expect(result.isError, output).toBe(true);
    expect(await read(cwd, "a.txt")).toBe("mine\ntheirs\n");
    // The error names the line of the script that called edit.
    expect(output).toMatch(/codemode\.js:3:/u);
  });
}, 90_000);

test("a script that fails after an edit still finishes the work after that edit", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await edit("a.txt", text => text + "more\\n");
throw new Error("own error");`,
      { "a.txt": "text\n" },
    );

    expect(result.isError, output).toBe(true);
    expect(await read(cwd, "a.txt")).toBe("text\nmore\n");
    expect(output.split("\n").filter((line) => line.includes("a.txt"))).toEqual([
      "a.txt:2 saved, +1 -0",
    ]);
  });
}, 90_000);

test("a file that a command removes after the edit is not a failure", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await edit("a.txt", text => text + "more\\n");
await bash("rm a.txt");
return "end";`,
      { "a.txt": "text\n" },
    );

    expect(result.isError, output).toBe(false);
    expect(output).toContain("end");
  });
}, 90_000);

test("write creates a file that gets the inode of a file that the agent read", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await tools.read({ path: "old.txt" });
await bash("inode=$(stat -c %i old.txt); rm old.txt; echo other > new.txt; for i in $(seq 50); do [ $(stat -c %i new.txt) = $inode ] && break; echo other > x$i; mv x$i new.txt; done");
await write("new.txt", "mine\\n");`,
      { "old.txt": "old\n" },
    );

    expect(result.isError, output).toBe(false);
    expect(await read(cwd, "new.txt")).toBe("mine\n");
  });
}, 90_000);

test("write creates a file again after a command removed it", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await write("a.txt", "one\\n");
await bash("rm a.txt");
await write("a.txt", "two\\n");`,
      {},
    );

    expect(result.isError, output).toBe(false);
    expect(await read(cwd, "a.txt")).toBe("two\n");
  });
}, 90_000);
