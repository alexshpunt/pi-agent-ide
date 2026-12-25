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
import { createLocalProviders } from "#agent-data/local/index.ts";
import { loadSupabaseConfig } from "#agent-data/supabase/config.ts";
import { createSupabaseProviders } from "#agent-data/supabase/provider.ts";
import { currentIde } from "./fixtures/current-ide.ts";

// Contract: the same real Pi tool calls read and edit task memory with either provider, chosen by
// the project config: compare-and-swap conflicts, milestones, history, old versions and refusals.
// The Supabase run uses a fake issue registered directly in Supabase, so no Linear request is made.
const root = path.dirname(import.meta.dirname);
const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };
const ISSUE_ID = "00000000-0000-4000-8000-000000000091";
const IDENTIFIER = "TEST-901";
const state = `task://${IDENTIFIER}/state`;
const findings = `task://${IDENTIFIER}/findings`;
const supabase = await loadSupabaseConfig();

type Operation = [string, string, Record<string, unknown>];

function operations(
  foreign: (section: string, expected: number, body: string) => string,
): Operation[] {
  return [
    ["guide", "read", { path: "docs:task-memory" }],
    ["empty-overview", "read", { path: `task://${IDENTIFIER.toLowerCase()}` }],
    ["empty-state", "read", { path: state }],
    ["create", "write", { path: state, content: "Current step: one\n- [ ] first\n- [ ] second\n" }],
    ["replace", "replace", { path: state, at: "- [ ] first", text: "- [x] first" }],
    ["findings", "write", { path: findings, content: "None yet.\n" }],
    ["append", "insert", { path: findings, after: "end", text: "- Fact one." }],
    ["foreign", "bash", { command: foreign("state", 2, "Current step: two (foreign)") }],
    ["stale-write", "write", { path: state, content: "stale whole body" }],
    ["reread", "read", { path: state }],
    ["fresh-write", "write", { path: state, content: "Current step: three\n" }],
    ["foreign-create", "bash", { command: foreign("verification", 0, "Plan: foreign") }],
    ["unread-write", "write", { path: `task://${IDENTIFIER}/verification`, content: "replaced" }],
    [
      "milestone",
      "write",
      { path: `task://${IDENTIFIER}/milestones/new`, content: "Step one done." },
    ],
    ["milestones", "read", { path: `task://${IDENTIFIER}/milestones` }],
    ["history", "read", { path: `${state}/history` }],
    ["old", "read", { path: `${state}/v1` }],
    ["old-write", "write", { path: `${state}/v1`, content: "x" }],
    ["old-replace", "replace", { path: `${state}/v1`, at: "first", text: "x" }],
    ["missing-version", "read", { path: `${state}/v99` }],
    ["delete", "delete", { path: state }],
    ["invalid", "write", { path: `task://${IDENTIFIER}/Bad`, content: "x" }],
    ["overview", "read", { path: `task://${IDENTIFIER}` }],
    ["sync", "write", { path: `task://${IDENTIFIER}/sync`, content: "" }],
  ];
}

const failures: Record<string, string> = {
  "stale-write": "TASK_MEMORY_CONFLICT",
  "unread-write": "TASK_MEMORY_READ_FIRST",
  "old-write": "TASK_MEMORY_READ_ONLY",
  "old-replace": "TASK_MEMORY_READ_ONLY",
  "missing-version": "TASK_MEMORY_VERSION_NOT_FOUND",
  delete: "TASK_MEMORY_DELETE_UNSUPPORTED",
  invalid: "TASK_MEMORY_INVALID_ADDRESS",
};

async function run(
  name: string,
  cwd: string,
  environment: Record<string, string>,
  list: Operation[],
) {
  const ide = await currentIde();
  const result = await new PiIntegrationTest({
    testName: name,
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    isolateUserResources: true,
    environment,
    extensions: [ide.extension, path.join(root, "src/index.ts")],
    tools: ["read", "write", "replace", "insert", "delete", "bash"],
    timeoutMs: 120000,
    conversation: [
      ...list.map(([id, tool, args]) =>
        assistantMessage([toolCall({ id, name: tool, arguments: args, ...once })], {
          stopReason: "toolUse",
        }),
      ),
      assistantMessage([text("Done.", once)]),
    ],
  }).run("Keep task memory.");
  await ide.record(result.artifacts.directory);
  return result;
}

type Result = Awaited<ReturnType<typeof run>>;

function expectCommon(result: Result, list: Operation[], expectedFailures: Record<string, string>) {
  for (const [id] of list) {
    const execution = getToolExecution(result, id);
    expect(execution.isError, `${id}: ${getToolResultText(result, id)}`).toBe(
      id in expectedFailures,
    );
    if (expectedFailures[id]) expect(JSON.stringify(execution), id).toContain(expectedFailures[id]);
  }
  expect(getToolResultText(result, "guide")).toContain("# Task memory");
  for (const id of ["foreign", "foreign-create"])
    expect(getToolResultText(result, id), id).toMatch(/foreign write/u);
  expect(getToolResultText(result, "reread")).toContain("Current step: two (foreign)");
  expect(getToolResultText(result, "milestones")).toContain("Step one done.");
  expect(getToolResultText(result, "history")).toContain(`${state}/v4`);
  expect(getToolResultText(result, "old")).toContain("- [ ] first");
  expect(getToolResultText(result, "overview")).toContain(`${state}: v4`);
}

async function expectStored(providers: {
  state: ReturnType<typeof createLocalProviders>["state"];
  milestones: ReturnType<typeof createLocalProviders>["milestones"];
}) {
  const id = IDENTIFIER;
  expect(await providers.state.readSection(id, "state")).toMatchObject({
    body: "Current step: three\n",
    version: 4,
  });
  // The insert tool decides where "end" lies relative to the final line break.
  expect((await providers.state.readSection(id, "findings"))?.body).toMatch(
    /^None yet\.\s*- Fact one\.\s*$/u,
  );
  expect((await providers.state.readSection(id, "verification"))?.body).toBe("Plan: foreign");
  expect((await providers.state.history(id, "state")).map((revision) => revision.version)).toEqual([
    4, 3, 2, 1,
  ]);
  expect((await providers.state.readVersion(id, "state", 2)).body).toBe(
    "Current step: one\n- [x] first\n- [ ] second\n",
  );
  const milestones = await providers.milestones.list(id);
  expect(milestones.map((milestone) => milestone.body)).toEqual(["Step one done."]);
  expect(milestones[0]?.author).toMatch(/^[^/]+\/.+/u);
}

test("Pi tools edit task memory in a local folder chosen by the project config", async () => {
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "task-state-local-"));
  const data = await mkdtemp(path.join(os.tmpdir(), "task-state-data-"));
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "task-state-agent-"));
  try {
    await mkdir(path.join(agentDir, "config"));
    await writeFile(
      path.join(agentDir, "config", "pi-agent-data.json"),
      JSON.stringify({
        projects: {
          // The harness runs Pi in its own workspace folder below `.tmp`; the entry covers every folder under it.
          [path.join(root, ".tmp")]: {
            providers: { state: "local", milestones: "local" },
            local: { folder: data, taskPrefix: "TEST" },
          },
        },
      }),
    );
    const foreignScript = path.join(root, "tests/fixtures/foreign-write-local.ts");
    const list = operations(
      (section, expected, body) =>
        `node ${foreignScript} ${data} ${IDENTIFIER} ${section} ${expected} '${body}'`,
    );
    // The Supabase settings must not matter: the config sends this project to the local folder.
    const result = await run(
      "task-state-local",
      cwd,
      { PI_AGENT_DATA_CONFIG: path.join(agentDir, "config", "pi-agent-data.json") },
      list,
    );
    expectCommon(result, list, failures);
    expect(getToolResultText(result, "empty-overview")).toContain("No task memory yet.");
    expect(getToolResultText(result, "sync")).toContain("nothing to mirror");
    expect(getToolResultText(result, "overview")).not.toContain("Linear");
    await expectStored(createLocalProviders({ folder: data, taskPrefix: "TEST" }));
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(data, { recursive: true, force: true });
    await rm(agentDir, { recursive: true, force: true });
  }
}, 180000);

const PROJECT_REF = "bcyaanddlxhjlxfmrvat";

/** The Supabase management token that deletes the fake issue: the environment or the CLI login file. */
async function managementToken(): Promise<string | undefined> {
  if (process.env.SUPABASE_ACCESS_TOKEN) return process.env.SUPABASE_ACCESS_TOKEN;
  try {
    return (await readFile(path.join(os.homedir(), ".supabase", "access-token"), "utf8")).trim();
  } catch {
    return undefined;
  }
}
const token = await managementToken();

/** Delete the fake issue, with its sections and milestones; no other row is touched. */
async function deleteIssue(): Promise<void> {
  const response = await fetch(
    `https://api.supabase.com/v1/projects/${PROJECT_REF}/database/query`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `delete from task_memory.issues where issue_id='${ISSUE_ID}'`,
      }),
    },
  );
  if (!response.ok)
    throw new Error(`cleanup failed: HTTP ${response.status} ${await response.text()}`);
}

async function register(): Promise<void> {
  const response = await fetch(`${supabase?.supabaseUrl}/rest/v1/rpc/task_memory_issue_register`, {
    method: "POST",
    headers: { apikey: supabase?.secretKey ?? "", "Content-Type": "application/json" },
    body: JSON.stringify({ p_issue_id: ISSUE_ID, p_identifier: IDENTIFIER, p_url: null }),
  });
  if (!response.ok) throw new Error(`register: HTTP ${response.status} ${await response.text()}`);
}

test.skipIf(!supabase || !token)(
  "Pi tools edit task memory in Supabase by default",
  async () => {
    await mkdir(path.join(root, ".tmp"), { recursive: true });
    const cwd = await mkdtemp(path.join(root, ".tmp", "task-state-supabase-"));
    const foreignScript = path.join(root, "tests/fixtures/foreign-write-supabase.mjs");
    await deleteIssue();
    await register();
    try {
      const list = operations(
        (section, expected, body) =>
          `node ${foreignScript} ${ISSUE_ID} ${section} ${expected} '${body}'`,
      );
      const result = await run(
        "task-state-supabase",
        cwd,
        {
          PI_AGENT_STATE_SUPABASE_URL: supabase?.supabaseUrl ?? "",
          PI_AGENT_STATE_SUPABASE_SECRET_KEY: supabase?.secretKey ?? "",
        },
        list,
      );
      // The fake issue does not exist in Linear: the Edge Function answers with a report of its errors,
      // and a report with errors is an error result that still carries the report.
      expectCommon(result, list, { ...failures, sync: "Linear sync reported errors" });
      expect(getToolResultText(result, "foreign")).toMatch(/foreign write 200 .*"ok"/u);
      expect(getToolResultText(result, "empty-overview")).toContain("## Sections");
      expect(getToolResultText(result, "sync")).toContain(`Mirrored ${IDENTIFIER} to Linear:`);
      expect(getToolResultText(result, "overview")).toContain("Linear mirror:");
      await expectStored(createSupabaseProviders());
    } finally {
      await deleteIssue();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  180000,
);
