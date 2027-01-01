import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolResultText,
  PiIntegrationTest,
  PiRun,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test/base";
import { expect, test } from "vitest";
import { createLocalProviders } from "#agent-data/local/index.ts";
import { currentIde } from "./fixtures/current-ide.ts";

// Contract: a session bound to a task with the bind_task tool gets the task's card, State and
// latest milestones back in the next model request after a compaction, with the provider the
// project config chooses, and a part the provider cannot read is reported instead of skipped.
const root = path.dirname(import.meta.dirname);
const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };

async function project(providers: Record<string, string>, status = "In Progress") {
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "task-binding-"));
  const data = await mkdtemp(path.join(os.tmpdir(), "task-binding-data-"));
  const configFolder = await mkdtemp(path.join(os.tmpdir(), "task-binding-config-"));
  const file = path.join(configFolder, "pi-agent-data.json");
  // The harness runs Pi in its own workspace folder below `.tmp`; the entry covers every folder under it.
  await writeFile(
    file,
    JSON.stringify({
      projects: {
        [path.join(root, ".tmp")]: { providers, local: { folder: data, taskPrefix: "TEST" } },
      },
    }),
  );
  const stored = createLocalProviders({ folder: data, taskPrefix: "TEST" });
  const { task } = await stored.tasks.create({
    title: "Bound probe task",
    description: "Probe card description.",
    status,
  });
  await stored.state.writeSection(task.id, "state", "Probe state: step two of three.\n", {
    expectedVersion: 0,
    author: "test",
  });
  await stored.milestones.append(task.id, { body: "Probe milestone one.", author: "test" });
  await stored.milestones.append(task.id, { body: "Probe milestone two.", author: "test" });
  return {
    cwd,
    file,
    id: task.id,
    stored,
    dispose: async () => {
      await rm(cwd, { recursive: true, force: true });
      await rm(data, { recursive: true, force: true });
      await rm(configFolder, { recursive: true, force: true });
    },
  };
}

async function run(name: string, cwd: string, file: string, id: string) {
  const ide = await currentIde();
  const result = await new PiIntegrationTest({
    testName: name,
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    isolateUserResources: true,
    environment: { PI_AGENT_DATA_CONFIG: file },
    extensions: [
      ide.extension,
      path.join(root, "src/index.ts"),
      path.join(import.meta.dirname, "fixtures/compact-once.ts"),
    ],
    tools: ["bind_task", "read"],
    timeoutMs: 120_000,
    conversation: [
      assistantMessage(
        [
          toolCall({
            id: "bind",
            name: "bind_task",
            arguments: { action: "bind", task: id },
            ...once,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      // Pi keeps the latest 20,000 tokens as they are, so a long reply gives the compaction older
      // messages to summarize.
      assistantMessage([text(`Bound. ${"Padding of the reply. ".repeat(5000)}`, once)]),
      assistantMessage([text("Continuing from the restored task.", once)]),
    ],
  }).run("Bind the session to the task.");
  await ide.record(result.artifacts.directory);
  return result;
}

/** Collects the session's pending-work items before and after binding to the task. */
async function runPending(name: string, cwd: string, file: string, id: string) {
  const ide = await currentIde();
  const result = await new PiIntegrationTest({
    testName: name,
    artifactsDir: testArtifactsDir(import.meta.filename),
    cwd,
    isolateUserResources: true,
    environment: { PI_AGENT_DATA_CONFIG: file },
    extensions: [
      ide.extension,
      path.join(root, "src/index.ts"),
      path.join(import.meta.dirname, "fixtures/pending-snapshot.ts"),
    ],
    tools: ["bind_task", "pending_snapshot"],
    timeoutMs: 120_000,
    conversation: [
      assistantMessage(
        [toolCall({ id: "before", name: "pending_snapshot", arguments: {}, ...once })],
        {
          stopReason: "toolUse",
        },
      ),
      assistantMessage(
        [
          toolCall({
            id: "bind",
            name: "bind_task",
            arguments: { action: "bind", task: id },
            ...once,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      assistantMessage(
        [toolCall({ id: "after", name: "pending_snapshot", arguments: {}, ...once })],
        {
          stopReason: "toolUse",
        },
      ),
      assistantMessage(
        [toolCall({ id: "clear", name: "bind_task", arguments: { action: "clear" }, ...once })],
        { stopReason: "toolUse" },
      ),
      assistantMessage(
        [toolCall({ id: "cleared", name: "pending_snapshot", arguments: {}, ...once })],
        {
          stopReason: "toolUse",
        },
      ),
      assistantMessage([text("Done.", once)]),
    ],
  }).run("Report the pending work around a task binding.");
  await ide.record(result.artifacts.directory);
  return result;
}

const pendingItems = (result: Awaited<ReturnType<typeof runPending>>, call: string): unknown =>
  JSON.parse(getToolResultText(result, call));

test("binding labels and clears a terminal and records its session in task memory", async () => {
  const kit = await project({ tasks: "local", state: "local", milestones: "local" });
  try {
    const bin = path.dirname(kit.file);
    const log = path.join(bin, "hc-calls");
    await writeFile(
      path.join(bin, "circus"),
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HC_TEST_LOG"\n',
      {
        mode: 0o755,
      },
    );
    const ide = await currentIde();
    const result = await new PiIntegrationTest({
      testName: "task-binding-herdr",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd: kit.cwd,
      isolateUserResources: true,
      environment: {
        PI_AGENT_DATA_CONFIG: kit.file,
        HC_TERMINAL_ID: "t42",
        HC_TEST_LOG: log,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      },
      extensions: [
        ide.extension,
        path.join(root, "src/index.ts"),
        path.join(import.meta.dirname, "fixtures/binding-origin.ts"),
      ],
      tools: ["bind_task"],
      timeoutMs: 120_000,
      conversation: [
        assistantMessage(
          [
            toolCall({
              id: "bind",
              name: "bind_task",
              arguments: { action: "bind", task: kit.id },
              ...once,
            }),
          ],
          { stopReason: "toolUse" },
        ),
        assistantMessage(
          [toolCall({ id: "clear", name: "bind_task", arguments: { action: "clear" }, ...once })],
          { stopReason: "toolUse" },
        ),
        assistantMessage([text("Done.", once)]),
      ],
    }).run("Bind and clear the task.");
    expect(getToolExecution(result, "bind").isError).toBe(false);
    expect(getToolExecution(result, "clear").isError).toBe(false);
    expect(await readFile(log, "utf8")).toContain(
      `label t42 herdr.task=${kit.id}\nlabel t42 herdr.task=\n`,
    );
    expect((await kit.stored.state.readSection(kit.id, "agents"))?.body).toContain(
      "herdr:workstation/t42",
    );
  } finally {
    await kit.dispose();
  }
}, 180_000);

test.each([false, true])(
  "restoring a bound session in another terminal republishes its label and address (reload=%s)",
  async (reload) => {
    const kit = await project({ tasks: "local", state: "local", milestones: "local" });
    try {
      const bin = path.dirname(kit.file);
      const log = path.join(bin, "hc-restore-calls");
      const session = path.join(bin, "bound-session.jsonl");
      await writeFile(
        path.join(bin, "circus"),
        '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HC_TEST_LOG"\n',
        {
          mode: 0o755,
        },
      );
      const ide = await currentIde();
      const extensions = [
        ide.extension,
        path.join(root, "src/index.ts"),
        path.join(import.meta.dirname, "fixtures/binding-origin.ts"),
        path.join(import.meta.dirname, "fixtures/restore-binding.ts"),
      ];
      const environment = {
        PI_AGENT_DATA_CONFIG: kit.file,
        HC_TEST_LOG: log,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      };
      const first = await new PiIntegrationTest({
        testName: "task-binding-before-restore",
        // The session must outlive a separate Pi process; a shared runner cannot model this.
        tuiSize: { cols: 100, rows: 30 },
        artifactsDir: testArtifactsDir(import.meta.filename),
        cwd: kit.cwd,
        isolateUserResources: true,
        environment: { ...environment, HC_TERMINAL_ID: "t42" },
        extensions,
        tools: ["bind_task"],
        timeoutMs: 120_000,
        conversation: [
          assistantMessage(
            [
              toolCall({
                id: "bind",
                name: "bind_task",
                arguments: { action: "bind", task: kit.id },
                ...once,
              }),
            ],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("Bound.", once)]),
        ],
      }).run("Bind the task.");
      expect(getToolExecution(first, "bind").isError).toBe(false);
      const persisted = (await PiRun.open(first.artifacts.run)).session;
      if (!persisted) throw new Error("Missing persisted session");
      await writeFile(session, persisted);
      const restored = await new PiIntegrationTest({
        testName: "task-binding-after-restore",
        tuiSize: { cols: 100, rows: 30 },
        artifactsDir: testArtifactsDir(import.meta.filename),
        cwd: kit.cwd,
        isolateUserResources: true,
        environment: {
          ...environment,
          HC_TERMINAL_ID: "t43",
          TEST_BINDING_SESSION: session,
          TEST_BINDING_RELOAD: reload ? "1" : "0",
        },
        extensions,
        tools: ["bind_task"],
        timeoutMs: 120_000,
        conversation: [
          assistantMessage(
            [toolCall({ id: "show", name: "bind_task", arguments: { action: "show" }, ...once })],
            { stopReason: "toolUse" },
          ),
          assistantMessage([text("Done.", once)]),
        ],
      }).run("/restore-binding");
      expect(getToolExecution(restored, "show").isError).toBe(false);
      expect(getToolResultText(restored, "show")).toContain(kit.id);
      const calls = await readFile(log, "utf8");
      const restoredLabels = calls
        .split("\n")
        .filter((line) => line === `label t43 herdr.task=${kit.id}`);
      expect(restoredLabels).toHaveLength(reload ? 2 : 1);
      expect(restored.state?.sessionId).toBe(first.state?.sessionId);
      const agents = (await kit.stored.state.readSection(kit.id, "agents"))?.body ?? "";
      expect(agents).toContain(
        `session ${first.state?.sessionId} | terminal: herdr:workstation/t43`,
      );
      expect(agents).not.toContain("herdr:workstation/t42");
    } finally {
      await kit.dispose();
    }
  },
  300_000,
);

test("a session bound to an open task reports it as pending work until it is cleared", async () => {
  const kit = await project({ tasks: "local", state: "local", milestones: "local" }, "In Review");
  try {
    const result = await runPending("task-binding-pending-open", kit.cwd, kit.file, kit.id);
    expect(pendingItems(result, "before")).toEqual([]);
    expect(pendingItems(result, "after")).toEqual([
      expect.objectContaining({ kind: "task", state: "In Review", wakes: false }),
    ]);
    expect(getToolResultText(result, "after")).toContain(kit.id);
    expect(pendingItems(result, "cleared")).toEqual([]);
  } finally {
    await kit.dispose();
  }
}, 180_000);

test("a session bound to a task that is already Done reports nothing", async () => {
  const kit = await project({ tasks: "local", state: "local", milestones: "local" }, "Done");
  try {
    const result = await runPending("task-binding-pending-done", kit.cwd, kit.file, kit.id);
    expect(pendingItems(result, "after")).toEqual([]);
  } finally {
    await kit.dispose();
  }
}, 180_000);

test("a session bound in a project without a task provider reports nothing", async () => {
  const kit = await project({ tasks: "default", state: "local", milestones: "local" });
  try {
    const result = await runPending("task-binding-pending-no-provider", kit.cwd, kit.file, kit.id);
    expect(pendingItems(result, "after")).toEqual([]);
  } finally {
    await kit.dispose();
  }
}, 180_000);

/** The text of each model request's messages. */
function requestTexts(result: Awaited<ReturnType<typeof run>>): string[] {
  return result.providerRequests.map((request) => JSON.stringify(request));
}

test("a bound session gets its task back in the request after a compaction", async () => {
  const kit = await project({ tasks: "local", state: "local", milestones: "local" });
  try {
    const result = await run("task-binding-local", kit.cwd, kit.file, kit.id);
    expect(getToolExecution(result, "bind").isError, getToolResultText(result, "bind")).toBe(false);
    expect(getToolResultText(result, "bind")).toContain(kit.id);
    const requests = requestTexts(result);
    expect(requests).toHaveLength(3);
    // Before the compaction nothing but the bind result names the task data.
    expect(requests[1]).not.toContain("Probe state");
    const after = requests[2] ?? "";
    expect(after).toContain("Summary of the earlier work.");
    expect(after).toContain("Bound probe task");
    expect(after).toContain("Probe card description.");
    expect(after).toContain("Probe state: step two of three.");
    expect(after).toContain("Probe milestone one.");
    expect(after).toContain("Probe milestone two.");
  } finally {
    await kit.dispose();
  }
}, 180_000);

test("a task part the provider cannot read is reported in the restored context", async () => {
  // Supabase has no configuration in the isolated test environment, so State cannot be read.
  const kit = await project({ tasks: "local", state: "supabase", milestones: "local" });
  try {
    const result = await run("task-binding-failure", kit.cwd, kit.file, kit.id);
    const after = requestTexts(result)[2] ?? "";
    expect(after).toContain("Bound probe task");
    expect(after).toContain("Probe milestone two.");
    expect(after).toContain("TASK_MEMORY_NOT_CONFIGURED");
    expect(after).not.toContain("Probe state");
  } finally {
    await kit.dispose();
  }
}, 180_000);
