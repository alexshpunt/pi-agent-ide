import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { queryLinear } from "pi-agent-ide/api/linear-axi";
import { createLinearOperations } from "#agent-data/linear/operations.ts";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { runScript } from "./run-script.ts";

// Contract: the same script in a real Pi creates, read, update, comment on, list and search tasks
// with either task provider, chosen by the project config: a local folder, or Linear (real
// workspace, temporary issues that the test deletes again).
const root = path.dirname(import.meta.dirname);
const WORKSPACE = "alexshpunt";
const TEAM = "LPT";

/** The whole flow as one Codemode script, because a Linear task identifier is only known after creation. */
function flowScript(marker: string, labels: [string, string]): string {
  return `
const marker = ${JSON.stringify(marker)};
const task = await write("task://new", JSON.stringify({ title: marker + " probe", description: "First body.", labels: [${JSON.stringify(labels[0])}] }));
await write("created-task-id.txt", task.slice("task://".length));
text("CREATED=" + task);
text("CARD1\\n" + await read(task));
await write(task + "/status", "In Progress");
await write(task + "/title", marker + " renamed\\n");
await write(task + "/labels", ${JSON.stringify(labels[1])} + "\\n");
await edit(task + "/description", (body) => body.replace("First", "Second"));
await write(task + "/comments/new", "Probe comment");
await write(task + "/milestones/new", "Probe milestone");
text("COMMENTS\\n" + await read(task + "/comments"));
text("LIST\\n" + await read("task://?status=" + encodeURIComponent("In Progress") + "&query=" + encodeURIComponent(marker)));
text("CARD2\\n" + await read(task));
`;
}

function expectFlow(output: string, marker: string, id: string): void {
  const section = (name: string, next: string) =>
    output.slice(output.indexOf(`${name}\n`), output.indexOf(`${next}\n`));
  const card1 = section("CARD1", "COMMENTS");
  expect(card1).toContain(`${marker} probe`);
  expect(card1).toContain("First body.");
  expect(section("COMMENTS", "LIST")).toContain("Probe comment");
  expect(section("LIST", "CARD2")).toContain(`task://${id}`);
  const card2 = output.slice(output.indexOf("CARD2\n"));
  for (const seen of [
    `${marker} renamed`,
    "In Progress",
    "Second body.",
    "Probe milestone",
    "Probe comment",
  ])
    expect(card2).toContain(seen);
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
    const { output, failed } = await runScript({
      testName: "task-cards-local",
      testFile: import.meta.filename,
      cwd,
      script: flowScript(marker, ["bug", "feature"]),
      environment: { PI_AGENT_DATA_CONFIG: config.file },
    });
    expect(failed, output).toBe(false);
    expectFlow(output, marker, "TEST-1");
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
  const parse = (data: unknown) => data as { issueDelete?: { success?: boolean } };
  const { issueDelete } = await queryLinear(
    parse,
    "mutation($id: String!) { issueDelete(id: $id) { success } }",
    { id: issue.uuid },
    { cwd: root },
    WORKSPACE,
  );
  if (issueDelete?.success !== true) {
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
      const { output, failed } = await runScript({
        testName: "task-cards-linear",
        testFile: import.meta.filename,
        cwd,
        script: flowScript(marker, ["Feature", "Refactor"]),
        environment: {
          PI_AGENT_DATA_CONFIG: config.file,
          LINEAR_AXI_CONNECTION_FILE: linearConnectionFile,
        },
        timeoutMs: 240_000,
      });
      expect(failed, output).toBe(false);
      const id = /CREATED=task:\/\/(LPT-\d+)/u.exec(output)?.[1];
      expect(id, output).toBeDefined();
      expectFlow(output, marker, id ?? "");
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
