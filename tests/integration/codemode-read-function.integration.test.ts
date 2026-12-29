import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultMessage,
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
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
    await writeFile(path.join(cwd, file), content);
  }
  const run = await new PiIntegrationTest({
    testName: "codemode-read-function",
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    rawMode: false,
    isolateUserResources: true,
    extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
    tools: ["read", "bash", "edit", "codemode"],
    timeoutMs: 60_000,
    conversation: [
      assistantMessage(
        [toolCall({ id: "script", name: "codemode", arguments: { code: script } })],
        {
          stopReason: "toolUse",
        },
      ),
      assistantMessage([text("Done.")]),
    ],
  }).run("Read the files");
  return { run, output: getToolResultText(run, "script"), result: getToolExecution(run, "script") };
}

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("read returns ordinary JavaScript values", async () => {
  await withTempWorkspace(async (cwd) => {
    await writeFile(path.join(cwd, "dot.png"), Buffer.from(PNG, "base64"));
    const { output, result, run } = await runScript(
      cwd,
      `const values = {};
values.text = await read("src/a.txt");
values.folder = await read("src");
values.lines = await read("src/a.txt", { filter: line => line !== "two", map: (line, index) => index + line });
values.error = await read("src/none.txt").catch(error => error.message);
values.old = await tools.read({ path: "src/a.txt" });
values.image = await read("dot.png");
return JSON.stringify(values);`,
      { "src/a.txt": "one\r\ntwo\r\nthree\r\n" },
    );

    expect(result.isError, output).toBe(false);
    const values = JSON.parse(
      output.slice(output.indexOf('{"text"'), output.lastIndexOf("}") + 1),
    ) as Record<string, unknown>;
    expect(values).toMatchObject({
      text: "one\ntwo\nthree\n",
      folder: ["a.txt"],
      lines: ["0one", "2three"],
    });
    expect(values["error"]).toContain("src/none.txt");
    expect(values["old"]).toBe(values["text"]);
    expect(values["image"]).toContain("dot.png");
    const images = getToolResultMessage(run, "script").content.filter(
      (block) => block.type === "image",
    );
    expect(images).toHaveLength(1);
  });
}, 90_000);

test("write keeps a change that somebody made after the script read the file", async () => {
  await withTempWorkspace(async (cwd) => {
    const { output, result } = await runScript(
      cwd,
      `await read("a.txt");
await bash("printf 'theirs\\\\n' > a.txt");
const errors = [];
await write("a.txt", "mine\\n").catch(error => errors.push(error.message));
await read("a.txt");
await write("a.txt", "mine\\n");
return errors.length;`,
      { "a.txt": "old\n" },
    );

    expect(result.isError, output).toBe(false);
    expect(output).toMatch(/^1$/mu);
    expect(await readFile(path.join(cwd, "a.txt"), "utf8")).toBe("mine\n");
  });
}, 90_000);

test("a model that calls read without a script gets the value", async () => {
  await withTempWorkspace(async (cwd) => {
    await mkdir(path.join(cwd, "src"));
    await writeFile(path.join(cwd, "src/a.txt"), "one\ntwo\n");
    await writeFile(path.join(cwd, "src/big.txt"), "line\n".repeat(5000));
    await writeFile(path.join(cwd, "dot.png"), Buffer.from(PNG, "base64"));
    const call = (id: string, file: string) =>
      toolCall({ id, name: "read", arguments: { path: file } });
    const run = await new PiIntegrationTest({
      testName: "direct-read",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      rawMode: false,
      isolateUserResources: true,
      extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
      timeoutMs: 60_000,
      conversation: [
        assistantMessage(
          [
            call("text", "src/a.txt"),
            call("folder", "src"),
            call("big", "src/big.txt"),
            call("image", "dot.png"),
            call("missing", "none.txt"),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done.")]),
      ],
    }).run("Read the files");

    expect(getToolResultText(run, "text")).toBe("one\ntwo\n");
    expect(getToolResultText(run, "folder")).toBe("a.txt\nbig.txt");
    const big = getToolResultText(run, "big");
    expect(big.startsWith("line\nline\n")).toBe(true);
    expect(big.length).toBeLessThan(20_000);
    expect(getToolResultMessage(run, "image").content).toContainEqual({
      type: "image",
      data: PNG,
      mimeType: "image/png",
    });
    expect(getToolExecution(run, "missing").isError).toBe(true);
  });
}, 90_000);
