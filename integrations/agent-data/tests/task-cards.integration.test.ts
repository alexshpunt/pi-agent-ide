import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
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
import { createLinearOperations } from "#agent-data/linear/operations.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { currentIde } from "./fixtures/current-ide.ts";

// Contract: the same real Pi tool calls create, read, update, comment on, list and search tasks
// with either task provider, chosen by the project config: a local folder, or Linear (real
// workspace, temporary issues that the test deletes again).
const root = path.dirname(import.meta.dirname);
const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };
const WORKSPACE = "alexshpunt";
const TEAM = "LPT";

/** The whole flow as one Codemode script, because a Linear task identifier is only known after creation. */
function flowScript(marker: string, labels: [string, string]): string {
  return `
const marker = ${JSON.stringify(marker)};
const created = await tools.write({
  path: "task://new",
  content: JSON.stringify({ title: marker + " probe", description: "First body.", labels: [${JSON.stringify(labels[0])}] }),
});
const id = created?.id;
if (!id) throw new Error("no task identifier in creation receipt");
await tools.write({ path: "created-task-id.txt", content: id });
text("CREATED=" + JSON.stringify(created) + " ID=" + id);
text("CARD1\\n" + (await tools.read({ path: "task://" + id }))?.text);
await tools.write({ path: "task://" + id + "/status", content: "In Progress" });
await tools.write({ path: "task://" + id + "/title", content: marker + " renamed\\n" });
await tools.write({ path: "task://" + id + "/labels", content: ${JSON.stringify(labels[1])} + "\\n" });
await tools.replace({ path: "task://" + id + "/description", at: "First", text: "Second" });
await tools.write({ path: "task://" + id + "/comments/new", content: "Probe comment" });
await tools.write({ path: "task://" + id + "/milestones/new", content: "Probe milestone" });
text("COMMENTS\\n" + (await tools.read({ path: "task://" + id + "/comments" }))?.text);
text("LIST\\n" + (await tools.read({ path: "task://?status=" + encodeURIComponent("In Progress") + "&query=" + encodeURIComponent(marker) }))?.text);
text("SEARCH\\n" + JSON.stringify(await tools.search({ query: marker, path: "task://" })));
text("CARD2\\n" + (await tools.read({ path: "task://" + id }))?.text);
`;
}

async function run(
  name: string,
  cwd: string,
  environment: Record<string, string>,
  code: string,
  timeoutMs: number,
) {
  const ide = await currentIde();
  const result = await new PiIntegrationTest({
    testName: name,
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    isolateUserResources: true,
    environment,
    extensions: [ide.extension, path.join(root, "src/index.ts"), "builtin:codemode"],
    tools: ["codemode", "read", "write", "replace", "insert", "search"],
    timeoutMs,
    conversation: [
      assistantMessage([toolCall({ id: "flow", name: "codemode", arguments: { code }, ...once })], {
        stopReason: "toolUse",
      }),
      assistantMessage([text("Done.", once)]),
    ],
  }).run("Work with tasks.");
  await ide.record(result.artifacts.directory);
  return result;
}

function expectFlow(result: Awaited<ReturnType<typeof run>>, marker: string, id: string): void {
  const output = getToolResultText(result, "flow");
  expect(getToolExecution(result, "flow").isError, output).toBe(false);
  const section = (name: string, next: string) =>
    output.slice(output.indexOf(`${name}\n`), output.indexOf(`${next}\n`));
  const card1 = section("CARD1", "COMMENTS");
  expect(card1).toContain(`${marker} probe`);
  expect(card1).toContain("First body.");
  expect(section("COMMENTS", "LIST")).toContain("Probe comment");
  expect(section("LIST", "SEARCH")).toContain(`task://${id}`);
  expect(section("SEARCH", "CARD2")).toContain(id);
  const card2 = output.slice(output.indexOf("CARD2\n"));
  expect(card2).toContain(`${marker} renamed`);
  expect(card2).toContain("In Progress");
  expect(card2).toContain("Second body.");
  expect(card2).toContain("Probe milestone");
  expect(card2).toContain("Probe comment");
}

async function configFile(
  project: string,
  entry: Record<string, unknown>,
): Promise<{ file: string; dispose: () => Promise<void> }> {
  const folder = await mkdtemp(path.join(os.tmpdir(), "task-cards-config-"));
  const file = path.join(folder, "pi-agent-data.json");
  await writeFile(file, JSON.stringify({ projects: { [project]: entry } }));
  return { file, dispose: () => rm(folder, { recursive: true, force: true }) };
}

test("Pi tools work with tasks in a local folder chosen by the project config", async () => {
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "task-cards-local-"));
  const data = await mkdtemp(path.join(os.tmpdir(), "task-cards-data-"));
  // The harness runs Pi in its own workspace folder below `.tmp`; the entry covers every folder under it.
  const config = await configFile(path.join(root, ".tmp"), {
    providers: { tasks: "local", state: "local", milestones: "local" },
    local: { folder: data, taskPrefix: "TEST" },
  });
  const marker = `Probe ${randomUUID().slice(0, 8)}`;
  try {
    const result = await run(
      "task-cards-local",
      cwd,
      { PI_AGENT_DATA_CONFIG: config.file },
      flowScript(marker, ["bug", "feature"]),
      120_000,
    );
    expectFlow(result, marker, "TEST-1");
    const stored = createLocalProviders({ folder: data, taskPrefix: "TEST" });
    expect(await stored.tasks.get("TEST-1")).toMatchObject({
      title: `${marker} renamed`,
      status: "In Progress",
      labels: ["feature"],
      description: "Second body.",
    });
    expect((await stored.tasks.comments("TEST-1")).map((comment) => comment.body)).toEqual([
      "Probe comment",
    ]);
    expect((await stored.milestones.list("TEST-1")).map((milestone) => milestone.body)).toEqual([
      "Probe milestone",
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(data, { recursive: true, force: true });
    await config.dispose();
  }
}, 180_000);

/** The Linear connection file of this machine's real agent directory; the test Pi process uses an isolated one. */
const linearConnectionFile = path.join(
  process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"),
  "config",
  "linear-axi",
  "connection.json",
);

/** Whether this machine has a Linear connection that the backend can use. */
async function hasLinearConnection(): Promise<boolean> {
  try {
    await readFile(linearConnectionFile);
    return true;
  } catch {
    return false;
  }
}

async function createdIssueId(cwd: string, marker: string): Promise<string | undefined> {
  try {
    return (await readFile(path.join(cwd, "created-task-id.txt"), "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    console.error(`Creation receipt unavailable; inspect Linear for ${marker}`);
    return undefined;
  }
}

/** Delete only the issue whose identifier came from this test's creation receipt. */
async function deleteProbeIssue(id: string, marker: string): Promise<void> {
  if (!/^LPT-\d+$/u.test(id)) throw new Error(`Invalid created issue identifier: ${id}`);
  const operations = createLinearOperations({ workspace: WORKSPACE, cwd: root });
  const result = await operations.invoke("get_issue", { id });
  const issue = result.data as { id?: string; uuid?: string; title?: string } | undefined;
  if (
    result.effect !== "applied" ||
    issue?.id !== id ||
    ![`${marker} probe`, `${marker} renamed`].includes(issue.title ?? "") ||
    !/^[0-9a-f-]{36}$/iu.test(issue.uuid ?? "")
  ) {
    throw new Error(`Cannot verify created issue ${id}; leaving it untouched`);
  }
  // Named by a variable so that the Linear sources stay out of this package's typecheck.
  const module = "pi-agent-linear/src/api-backend.ts";
  const { createLinearApiExecutor } = (await import(module)) as {
    createLinearApiExecutor: () => (
      workspace: string,
      input: Record<string, unknown>,
      cwd: string,
    ) => Promise<unknown>;
  };
  const deleted = (await createLinearApiExecutor()(
    WORKSPACE,
    {
      query: "mutation($id: String!) { issueDelete(id: $id) { success } }",
      variables: { id: issue.uuid },
    },
    root,
  )) as { outcome?: string; data?: { issueDelete?: { success?: boolean } } };
  if (deleted.outcome !== "success" || deleted.data?.issueDelete?.success !== true) {
    throw new Error(`Deletion of ${id} was not confirmed; inspect the issue before retrying`);
  }
}

test.skipIf(!(await hasLinearConnection()))(
  "Pi tools work with tasks in Linear chosen by the project config",
  async () => {
    await mkdir(path.join(root, ".tmp"), { recursive: true });
    const cwd = await mkdtemp(path.join(root, ".tmp", "task-cards-linear-"));
    const data = await mkdtemp(path.join(os.tmpdir(), "task-cards-data-"));
    const config = await configFile(path.join(root, ".tmp"), {
      providers: { tasks: "linear", state: "local", milestones: "local" },
      local: { folder: data, taskPrefix: "TEST" },
      linear: { workspace: WORKSPACE, team: TEAM },
    });
    const marker = `TEMP LPT-1936 ${randomUUID()}`;
    try {
      const result = await run(
        "task-cards-linear",
        cwd,
        { PI_AGENT_DATA_CONFIG: config.file, LINEAR_AXI_CONNECTION_FILE: linearConnectionFile },
        flowScript(marker, ["Feature", "Refactor"]),
        240_000,
      );
      const output = getToolResultText(result, "flow");
      const id = /ID=(LPT-\d+)/u.exec(output)?.[1];
      expect(id, output).toBeDefined();
      expectFlow(result, marker, id ?? "");
      const stored = await createLinearOperations({ workspace: WORKSPACE, cwd: root }).invoke(
        "get_issue",
        { id },
      );
      expect(stored.data).toMatchObject({
        title: `${marker} renamed`,
        status: "In Progress",
        labels: ["Refactor"],
        description: "Second body.",
      });
    } finally {
      const createdId = await createdIssueId(cwd, marker);
      if (createdId) await deleteProbeIssue(createdId, marker);
      await rm(cwd, { recursive: true, force: true });
      await rm(data, { recursive: true, force: true });
      await config.dispose();
    }
  },
  300_000,
);
