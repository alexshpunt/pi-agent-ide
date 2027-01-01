import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { loadSupabaseConfig } from "#agent-data/supabase/config.ts";
import { createSupabaseProviders } from "#agent-data/supabase/provider.ts";
import { runScript } from "./run-script.ts";

// Contract: the same script in a real Pi reads and edits task memory with either provider, chosen by
// the project config: compare-and-swap conflicts, milestones, history, old versions and refusals.
// The Supabase run uses a fake issue registered directly in Supabase, so no Linear request is made.
const root = path.dirname(import.meta.dirname);
const ISSUE_ID = "00000000-0000-4000-8000-000000000091";
const IDENTIFIER = "TEST-901";
const task = `task://${IDENTIFIER}`;
const supabase = await loadSupabaseConfig();

/** `foreign` gives the command with which another program saves a section. */
function flowScript(foreign: (section: string, expected: number, body: string) => string): string {
  return `
const task = ${JSON.stringify(task)};
const show = (name, value) => text(name + ": " + value);
const stop = (name, action) => action.then(() => show(name, "DONE"), (error) => show(name, "STOP " + error.message));
const other = async (command) => show("foreign", (await bash(command)).output);
show("empty overview", await read(task.toLowerCase()));
await write(task + "/state", "Current step: one\\n- [ ] first\\n- [ ] second\\n");
await edit(task + "/state", (body) => body.replace("- [ ] first", "- [x] first"));
await write(task + "/findings", "None yet.\\n");
await edit(task + "/findings", (body) => body + "- Fact one.\\n");
await other(${JSON.stringify(foreign("state", 2, "Current step: two (foreign)"))});
await stop("stale write", write(task + "/state", "stale whole body"));
show("reread", await read(task + "/state"));
await write(task + "/state", "Current step: three\\n");
await other(${JSON.stringify(foreign("verification", 0, "Plan: foreign"))});
await stop("unread write", write(task + "/verification", "replaced"));
await write(task + "/milestones/new", "Step one done.");
show("milestones", await read(task + "/milestones"));
show("history", await read(task + "/state/history"));
show("old", await read(task + "/state/v1"));
await stop("old write", write(task + "/state/v1", "x"));
await stop("old edit", edit(task + "/state/v1", () => "x"));
await stop("missing version", read(task + "/state/v99"));
await stop("invalid", write(task + "/Bad", "x"));
show("overview", await read(task));
await stop("sync", write(task + "/sync", ""));`;
}

const refused = [
  "stale write",
  "unread write",
  "old write",
  "old edit",
  "missing version",
  "invalid",
];

function expectCommon(output: string): void {
  for (const name of refused) expect(output, name).toContain(`${name}: STOP `);
  expect(output.match(/^foreign: .*foreign write/gmu)).toHaveLength(2);
  for (const seen of [
    "reread: Current step: two (foreign)",
    "Step one done.",
    `${task}/state/v4`,
    "- [ ] first",
    `${task}/state: v4`,
  ])
    expect(output).toContain(seen);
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
  expect((await providers.state.readSection(id, "findings"))?.body).toBe(
    "None yet.\n- Fact one.\n",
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
    // The Supabase settings must not matter: the config sends this project to the local folder.
    const { output, failed } = await runScript({
      testName: "task-state-local",
      testFile: import.meta.filename,
      cwd,
      environment: { PI_AGENT_DATA_CONFIG: path.join(agentDir, "config", "pi-agent-data.json") },
      script: flowScript(
        (section, expected, body) =>
          `node ${foreignScript} ${data} ${IDENTIFIER} ${section} ${expected} '${body}'`,
      ),
    });
    expect(failed, output).toBe(false);
    expectCommon(output);
    expect(output).toContain("sync: DONE");
    expect(output).not.toContain("Linear");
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
      const { output, failed } = await runScript({
        testName: "task-state-supabase",
        testFile: import.meta.filename,
        cwd,
        environment: {
          PI_AGENT_STATE_SUPABASE_URL: supabase?.supabaseUrl ?? "",
          PI_AGENT_STATE_SUPABASE_SECRET_KEY: supabase?.secretKey ?? "",
        },
        script: flowScript(
          (section, expected, body) =>
            `node ${foreignScript} ${ISSUE_ID} ${section} ${expected} '${body}'`,
        ),
      });
      expect(failed, output).toBe(false);
      expectCommon(output);
      expect(output).toMatch(/foreign write 200 .*"ok"/u);
      // The fake issue does not exist in Linear, so the mirror reports its errors.
      expect(output).toMatch(new RegExp(`sync: STOP [^]*${IDENTIFIER}`, "u"));
      expect(output).toContain("Linear mirror:");
      await expectStored(createSupabaseProviders());
    } finally {
      await deleteIssue();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  180000,
);
