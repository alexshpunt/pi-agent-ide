import { PiIntegrationTest } from "#integration/support/pi-runtime/native-pi-coding-agent-test.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test";
import { expect, test } from "vitest";
import {
  enableNativeCodemode,
  withTempWorkspace,
} from "#integration/support/pi-runtime/fixtures.ts";
import { MAX_OPENED_FILES } from "#src/plugins/pi-agent-ide-lsp/src/lsp/clang-coverage.ts";

// After a fatal clang error, such as a missing #include, clang stops instantiating templates. The
// loop over a container type first used after it then has no reference in clangd's background
// index, and clang reports no error there.
const LIB = [
  "#pragma once",
  "struct Vec3fForm { float x, y, z; };",
  "inline Vec3fForm call_normalize_routine(const Vec3fForm& a) { return a; }",
  "template <class T> struct List {",
  "  T* data; int n;",
  "  T* begin() { return data; }",
  "  T* end() { return data + n; }",
  "};",
  "",
].join("\n");
function user(name: string, missingInclude: boolean): string {
  return [
    '#include "lib.h"',
    missingInclude ? '#include "does_not_exist.h"' : "// no other include",
    `struct Shape_${name} { List<Vec3fForm> locations; };`,
    `void loop_${name}(Shape_${name} s) { for (auto& p : s.locations) p = call_normalize_routine(p); }`,
    `void plain_${name}(Vec3fForm v) { v = call_normalize_routine(v); }`,
    "",
  ].join("\n");
}

async function workspace(cwd: string, files: Record<string, string>): Promise<void> {
  await mkdir(path.join(cwd, ".pi"), { recursive: true });
  for (const [name, content] of Object.entries(files))
    await writeFile(path.join(cwd, name), content);
  const sources = Object.keys(files).filter((name) => name.endsWith(".cpp"));
  await writeFile(
    path.join(cwd, "compile_commands.json"),
    JSON.stringify(
      sources.map((file) => ({
        directory: cwd,
        file,
        arguments: ["clang++", "-std=c++17", "-c", file],
      })),
    ),
  );
}

/** Renames the function at a place of `file` with the language server and applies the answer. */
async function rename(
  cwd: string,
  testName: string,
  file: string,
  line: number,
  character: number,
) {
  await enableNativeCodemode(cwd);
  const script = `const change = await lsp("textDocument/rename", {
  textDocument: { uri: "${file}" },
  position: { line: ${line}, character: ${character} },
  newName: "renamed_routine",
});
await edit(change);`;
  const result = await new PiIntegrationTest({
    testName,
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    rawMode: false,
    extensions: [path.resolve("src/pi-agent-ide.ts"), "builtin:codemode"],
    tools: ["codemode", "lsp", "edit"],
    timeoutMs: 150_000,
    conversation: [
      assistantMessage(
        [toolCall({ id: "rename", name: "codemode", arguments: { code: script } })],
        { stopReason: "toolUse" },
      ),
      assistantMessage([text("Done.")]),
    ],
  }).run("Rename call_normalize_routine");
  return {
    output: getToolResultText(result, "rename"),
    failed: getToolExecution(result, "rename").isError,
  };
}

const renameInLib = (cwd: string, testName: string) => rename(cwd, testName, "lib.h", 2, 17);

test("a fatal error in a file the server has not opened refuses the rename", async () => {
  await withTempWorkspace(async (cwd) => {
    const broken = user("b", true);
    await workspace(cwd, { "lib.h": LIB, "a.cpp": user("a", false), "b.cpp": broken });
    const { failed, output } = await renameInLib(cwd, "fatal-unopened");

    expect(failed, output).toBe(true);
    expect(output).toContain("b.cpp:2 'does_not_exist.h' file not found");
    expect(await readFile(path.join(cwd, "lib.h"), "utf8")).toBe(LIB);
    expect(await readFile(path.join(cwd, "b.cpp"), "utf8")).toBe(broken);
  });
}, 180_000);

test("a rename reaches the calls in files the server has not opened", async () => {
  await withTempWorkspace(async (cwd) => {
    await workspace(cwd, { "lib.h": LIB, "a.cpp": user("a", false), "b.cpp": user("b", false) });
    const { failed, output } = await renameInLib(cwd, "rename-unopened");

    expect(failed, output).toBe(false);
    for (const file of ["a.cpp", "b.cpp"]) {
      const content = await readFile(path.join(cwd, file), "utf8");
      expect(content).not.toContain("call_normalize_routine");
      expect(content.match(/renamed_routine\(/gu)).toHaveLength(2);
    }
  });
}, 180_000);

test("files beyond the opening limit are named and refuse the rename", async () => {
  await withTempWorkspace(async (cwd) => {
    const files: Record<string, string> = { "lib.h": LIB };
    for (let index = 0; index < MAX_OPENED_FILES + 2; index++)
      files[`c${String(index).padStart(2, "0")}.cpp`] = user(`c${index}`, false);
    await workspace(cwd, files);
    const { failed, output } = await renameInLib(cwd, "opening-limit");

    expect(failed, output).toBe(true);
    for (const file of Object.keys(files).slice(-2)) expect(output).toContain(file);
    expect(await readFile(path.join(cwd, "lib.h"), "utf8")).toBe(LIB);
  });
}, 300_000);

test("a rename leaves names the compiler corrected from a misspelling as written", async () => {
  await withTempWorkspace(async (cwd) => {
    // Clang binds each misspelled call within a small edit distance to the declared function, and
    // clangd then renames it as a reference. Only the last call names the function.
    const source = [
      "void call_normalize_routine(int x) {}",
      "int main() {",
      ...Array.from({ length: 30 }, (_, index) => `  FuncCallNormalizeRoutine(${index});`),
      "  call_normalize_routine(99);",
      "}",
      "",
    ].join("\n");
    await writeFile(path.join(cwd, "main.cpp"), source);
    const { failed, output } = await rename(cwd, "corrected-names", "main.cpp", 0, 5);

    expect(failed, output).toBe(false);
    expect(await readFile(path.join(cwd, "main.cpp"), "utf8")).toBe(
      source.replaceAll("call_normalize_routine", "renamed_routine"),
    );
  });
}, 180_000);
