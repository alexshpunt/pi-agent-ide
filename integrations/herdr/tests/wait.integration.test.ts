import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  getToolExecution,
  getToolExecutionDetails,
  getToolResultText,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
} from "pi-coding-agent-test/base";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";

const root = path.dirname(import.meta.dirname);
const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };
const calls = (...items: [string, string, Record<string, unknown>][]) =>
  assistantMessage(
    items.map(([id, name, args]) => toolCall({ id, name, arguments: args, ...once })),
    { stopReason: "toolUse" },
  );

// Contract: wait_for_agents is found through tool_search, returns in the foreground, delivers background results
// to an idle agent, and moves a foreground wait to the background when a new message arrives.
test("wait_for_agents waits in the foreground, in the background and after a new message", async () => {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-wait-"));
  try {
    const result = await new PiIntegrationTest({
      testName: "herdr-wait",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [
        ide.extension,
        "builtin:tool-search",
        path.join(root, "tests/fixtures/wait-bridge.ts"),
      ],
      tools: ["read", "tool_search", "herdr_wait_fixture"],
      timeoutMs: 90000,
      conversation: [
        calls(["search", "tool_search", { query: "wait_for_agents" }]),
        calls(
          ["foreground", "wait_for_agents", { path: "herdr:t9" }],
          ["unknown", "wait_for_agents", { path: ["herdr:t9", "herdr:t99"] }],
        ),
        calls([
          "background",
          "wait_for_agents",
          { path: ["herdr:t7", "herdr:t8"], background: true },
        ]),
        calls(["finish-t7", "herdr_wait_fixture", { terminal: "t7", status: "done" }]),
        assistantMessage([text("Other work finished.", once)]),
        calls(
          ["released", "wait_for_agents", { path: "herdr:t10" }],
          ["steer", "herdr_wait_fixture", { steer: "steer-message-fixture" }],
        ),
        calls(["finish-t10", "herdr_wait_fixture", { terminal: "t10", status: "done" }]),
        assistantMessage([text("Released wait checked.", once)]),
        assistantMessage([text("Fixture complete.", once)]),
      ],
    }).run("Coordinate the fixture agents and wait for them.");
    await ide.record(result.artifacts.directory);

    expect(getToolExecutionDetails(getToolExecution(result, "search"))).toMatchObject({
      loaded: ["wait_for_agents"],
    });
    expect(getToolExecution(result, "foreground").isError).toBe(false);
    expect(getToolExecutionDetails(getToolExecution(result, "foreground"))).toMatchObject({
      agents: ["herdr:t9"],
      status: "stopped",
    });
    expect(getToolResultText(result, "foreground")).toContain("reply-of-t9 (done)");
    expect(getToolExecution(result, "unknown").isError).toBe(true);
    expect(getToolResultText(result, "unknown")).toContain("HERDR_UNKNOWN_AGENT");
    expect(getToolExecutionDetails(getToolExecution(result, "background"))).toMatchObject({
      status: "waiting",
      agents: ["herdr:t7", "herdr:t8"],
    });
    expect(getToolExecutionDetails(getToolExecution(result, "released"))).toMatchObject({
      agents: ["herdr:t10"],
      status: "waiting",
    });

    const snapshot = result.traceEvents.findLast((event) => event.type === "session_snapshot");
    const branch = snapshot?.branch as {
      type: string;
      customType?: string;
      content?: unknown;
      display?: boolean;
    }[];
    const messages = branch
      .filter(
        (entry) => entry.type === "custom_message" && entry.customType === "herdr-agents-wait",
      )
      .map((entry) => {
        expect(entry.display).toBe(false);
        return String(entry.content);
      });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain("herdr:t7");
    expect(messages[0]).toContain("reply-of-t7 (done)");
    expect(messages[0]).toContain("herdr:t8");
    expect(messages[1]).toContain("herdr:t10");
    expect(messages[1]).toContain("reply-of-t10 (done)");

    const requests = result.providerRequests.map((request) => JSON.stringify(request));
    expect(requests).toHaveLength(9);
    // The steering message reached the model right after the released wait, before the agents finished.
    expect(requests[6]).toContain("steer-message-fixture");
    expect(requests[6]).not.toContain("reply-of-t10 (done)");
    expect(requests[8]).toContain("reply-of-t10 (done)");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);

test.each(["after", "during"])(
  "background wait delivers once when an agent stops %s reload",
  async (mode) => {
    const ide = await currentIde();
    await mkdir(path.join(root, ".tmp"), { recursive: true });
    const cwd = await mkdtemp(path.join(root, ".tmp", "herdr-wait-reload-"));
    await mkdir(path.join(cwd, ".pi"));
    await writeFile(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify({ compaction: { keepRecentTokens: 100 } }),
    );
    try {
      const result = await new PiIntegrationTest({
        testName: `herdr-wait-reload-${mode}`,
        artifactsDir: testArtifactsDir(import.meta.filename),
        cwd,
        isolateUserResources: true,
        rawMode: false,
        tuiSize: { cols: 100, rows: 30 },
        extensions: [
          ide.extension,
          "builtin:tool-search",
          path.join(root, "tests/fixtures/wait-bridge.ts"),
        ],
        tools: ["tool_search", "herdr_wait_fixture"],
        environment: { HERDR_WAIT_RELOAD_FIXTURE: mode },
        timeoutMs: 90000,
        conversation: [
          assistantMessage(
            [
              text("fixture ".repeat(12000), once),
              toolCall({
                id: "search-reload",
                name: "tool_search",
                arguments: { query: "wait_for_agents" },
                ...once,
              }),
            ],
            { stopReason: "toolUse" },
          ),
          calls(["background-reload", "wait_for_agents", { path: "herdr:t7", background: true }]),
          assistantMessage([text("Waiting.", once)]),
          calls(["pending-reload", "herdr_wait_fixture", { pending: true }]),
          calls(["finish-reload", "herdr_wait_fixture", { terminal: "t7", status: "done" }]),
          assistantMessage([text("Result received.", once)]),
          calls(["pending-again", "herdr_wait_fixture", { pending: true }]),
          assistantMessage([text("No duplicate.", once)]),
          calls(["pending-resume", "herdr_wait_fixture", { pending: true }]),
          assistantMessage([text("Resumed.", once)]),
        ],
      }).run("/wait-fixture-reload");
      await ide.record(result.artifacts.directory);
      expect(getToolExecutionDetails(getToolExecution(result, "background-reload"))).toMatchObject({
        status: "waiting",
      });
      expect(getToolExecutionDetails(getToolExecution(result, "pending-reload"))).toMatchObject({
        items: [{ kind: "agent wait", summary: "herdr:t7", state: "waiting" }],
      });
      expect(getToolExecutionDetails(getToolExecution(result, "pending-again"))).toMatchObject({
        items: [],
      });
      expect(getToolExecutionDetails(getToolExecution(result, "pending-resume"))).toMatchObject({
        items: [],
      });
      const snapshot = result.traceEvents.findLast((event) => event.type === "session_snapshot");
      const branch = snapshot?.branch as { type: string; customType?: string; content?: unknown }[];
      expect(branch.some((entry) => entry.type === "compaction")).toBe(true);
      const messages = branch.filter(
        (entry) => entry.type === "custom_message" && entry.customType === "herdr-agents-wait",
      );
      expect(messages).toHaveLength(1);
      expect(String(messages[0].content)).toContain("reply-of-t7 (done)");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
  120000,
);
