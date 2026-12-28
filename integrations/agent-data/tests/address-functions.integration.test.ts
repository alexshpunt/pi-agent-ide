import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test/base";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";

// Contract: a script uses task:// and memory:// with the same read, edit and write as files, and a
// call that fails throws an error that names the next step.
const root = path.dirname(import.meta.dirname);

const record = (summary: string): string =>
  `---\nkind: fact\nsummary: ${summary}\ndate: 2026-01-02\nsource_session: demo-session\n---\n\nIt is in the cupboard.\n`;

const script = `
const failure = async (action) => {
  try {
    await action();
  } catch (error) {
    return error.message;
  }
  return "no error";
};
const values = {};
const task = await write("task://new", JSON.stringify({ title: "Parser drops quotes", description: "First body." }));
values.task = task;
values.edited = await edit(task + "/description", (text) => text.replace("First", "Second"));
values.description = await read(task + "/description");
values.state = await write(task + "/state", "Step 1");
values.stateEdit = await edit(task + "/state", (text) => text + "\\nStep 2");
values.stateText = await read(task + "/state");
values.comment = await write(task + "/comments/new", "A note");
values.milestone = await write(task + "/milestones/new", "Began");
values.found = await read("task://?query=parser%20second");
values.readOnly = await failure(() => edit(task, () => "x"));
values.badTask = await failure(() => write("task://new", "Parser"));
values.record = await read("memory://toys/kite");
values.recordEdit = await edit("memory://toys/kite", (text) => text.replace("cupboard", "garage"));
values.badRecord = await failure(() => write("memory://toys/ball", "It is red."));
await write("memory://toys/ball", ${JSON.stringify(record("Where the red ball is."))});
values.lines = (await read("memory://toys?query=red")).split("\\n").filter((line) => line.includes("summary"));
values.missing = await failure(() => read("memory://toys/none"));
return JSON.stringify(values);
`;

test("a script reads, edits and writes tasks and memory records like files", async () => {
  const ide = await currentIde();
  const folder = path.join(root, ".tmp");
  await mkdir(folder, { recursive: true });
  const cwd = await mkdtemp(path.join(folder, "address-functions-"));
  const data = await mkdtemp(path.join(os.tmpdir(), "address-functions-data-"));
  try {
    const toys = path.join(data, "memory", "toys");
    await mkdir(toys, { recursive: true });
    await writeFile(path.join(toys, "_catalog.md"), "---\nkind: catalog\nsummary: Toys.\n---\n");
    await writeFile(path.join(toys, "kite.md"), record("Where the blue kite is."));
    const config = path.join(data, "pi-agent-data.json");
    await writeFile(
      config,
      JSON.stringify({
        projects: {
          [folder]: {
            providers: { tasks: "local", state: "local", milestones: "local", memory: "local" },
            local: { folder: data, taskPrefix: "TEST", memoryFolder: "memory" },
          },
        },
      }),
    );
    const result = await new PiIntegrationTest({
      testName: "address-functions",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      environment: { PI_AGENT_DATA_CONFIG: config },
      extensions: [ide.extension, path.join(root, "src/index.ts"), "builtin:codemode"],
      timeoutMs: 90_000,
      conversation: [
        assistantMessage(
          [toolCall({ id: "flow", name: "codemode", arguments: { code: script } })],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done.")]),
      ],
    }).run("Work with tasks and memory.");
    await ide.record(result.artifacts.directory);

    const output = getToolResultText(result, "flow");
    expect(getToolExecution(result, "flow").isError, output).toBe(false);
    const values = JSON.parse(/^\{.*\}$/mu.exec(output)?.[0] ?? "null") as Record<string, unknown>;
    expect(values).toMatchObject({
      task: "task://TEST-1",
      edited: true,
      description: "Second body.",
      stateEdit: true,
      stateText: "Step 1\nStep 2",
      comment: "task://TEST-1/comments",
      milestone: "task://TEST-1/milestones",
      found:
        "task://TEST-1/title:1:Parser drops quotes\ntask://TEST-1/description:1:Second body.\n",
      record: record("Where the blue kite is."),
      recordEdit: true,
      lines: ["memory://toys/ball:3:summary: Where the red ball is."],
    });
    expect(values.readOnly).toMatch(/^TASK_MEMORY_READ_ONLY: task:\/\/TEST-1\./u);
    expect(values.badTask).toMatch(/^TASK_INVALID_FIELD: task:\/\/new\..*"title"/u);
    expect(values.badRecord).toMatch(/^MEMORY_FRONT_MATTER_MISSING: .*source_session:/su);
    expect(values.missing).toMatch(/^MEMORY_NOT_FOUND: memory:\/\/toys\/none\./u);
    expect(await readFile(path.join(toys, "kite.md"), "utf8")).toContain("garage");
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(data, { recursive: true, force: true });
  }
}, 120_000);
