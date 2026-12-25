import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
const launch = [
  "sub",
  "subagent",
  { name: "research-tooltips", task: "Find how GPUI shows tooltips.", profile: "research" },
] satisfies [string, string, Record<string, unknown>];

interface FixtureState {
  agent: unknown;
  bookmark: unknown;
  parkArgs: Record<string, unknown>[];
  restoreArgs: Record<string, unknown>[];
  forgotten: string[];
}
type Entry = { type: string; customType?: string; content?: unknown; data?: unknown };

async function session<T>(name: string, run: (cwd: string) => Promise<T>): Promise<T> {
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", `${name}-`));
  try {
    return await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

// Contract: park closes the caller's helper and ends its follow, so no stop notice arrives for it; the bookmark shows
// in the Parked section of herdr:; restore starts the helper on its own session, followed like a fresh one, so its
// next stop wakes the caller again.
test("park ends the follow, herdr: lists the bookmark and restore follows the helper again", async () => {
  const ide = await currentIde();
  await session("herdr-park", async (cwd) => {
    const result = await new PiIntegrationTest({
      testName: "herdr-park-restore",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [ide.extension, path.join(root, "tests/fixtures/park-bridge.ts")],
      tools: ["read", "write", "delete", "subagent", "park", "restore", "herdr_park_fixture"],
      timeoutMs: 90000,
      conversation: [
        calls(launch),
        calls(["park", "park", { terminal: "herdr:laptop/t7" }]),
        calls(["list", "read", { path: "herdr:" }]),
        calls(["parked", "herdr_park_fixture", {}]),
        calls([
          "restore",
          "restore",
          { bookmark: "research-tooltips", message: "Check the popovers next." },
        ]),
        calls(["finish", "herdr_park_fixture", { status: "done", reply: "popovers-checked" }]),
        assistantMessage([text("Waiting for the helper.", once)]),
        assistantMessage([text("The helper reported.", once)]),
      ],
    }).run("Park the research helper, then bring it back for the next request.");
    await ide.record(result.artifacts.directory);

    expect(getToolExecution(result, "park").isError).toBe(false);
    expect(getToolResultText(result, "park")).toContain("pk-1a2b3c4d");
    expect(getToolExecutionDetails(getToolExecution(result, "park"))).toMatchObject({
      kind: "herdr-park",
      bookmark: "pk-1a2b3c4d",
      terminal: "laptop/t7",
    });
    expect(getToolResultText(result, "list")).toContain("Parked");
    expect(getToolResultText(result, "list")).toContain("pk-1a2b3c4d");
    const parked = getToolExecutionDetails(getToolExecution(result, "parked")) as FixtureState;
    expect(parked.agent).toBeNull();
    expect(parked.parkArgs[0]).toMatchObject({ terminal: "laptop/t7", pid: 7, session: "sub" });

    expect(getToolExecution(result, "restore").isError).toBe(false);
    expect(getToolResultText(result, "restore")).toContain("herdr:laptop/t8");
    expect(getToolExecutionDetails(getToolExecution(result, "restore"))).toMatchObject({
      terminal: "laptop/t8",
      kind: "subagent",
      bookmark: "pk-1a2b3c4d",
    });
    const state = getToolExecutionDetails(getToolExecution(result, "finish")) as FixtureState;
    expect(state.restoreArgs).toHaveLength(1);
    expect(state.restoreArgs[0]).toMatchObject({
      id: "pk-1a2b3c4d",
      requestId: "restore-pk-1a2b3c4d",
      message: "Check the popovers next.",
    });

    const snapshot = result.traceEvents.findLast((event) => event.type === "session_snapshot");
    const branch = snapshot?.branch as Entry[];
    // The parked helper never reported; only the restored one did, once, after it stopped.
    const notices = branch
      .filter((entry) => entry.type === "custom_message" && entry.customType === "herdr-replica")
      .map((entry) => String(entry.content));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("herdr:laptop/t8");
    expect(notices[0]).toContain("popovers-checked");
    const closed = branch.filter(
      (entry) => entry.type === "custom" && entry.customType === "herdr-replica-closed",
    );
    expect(closed.some((entry) => JSON.stringify(entry.data).includes("pk-1a2b3c4d"))).toBe(true);
  });
}, 120000);

// Contract: herdr:parked/<id> shows one bookmark and delete on it forgets the bookmark without touching any agent.
test("the caller reads one parked bookmark and forgets it", async () => {
  const ide = await currentIde();
  await session("herdr-forget", async (cwd) => {
    const result = await new PiIntegrationTest({
      testName: "herdr-park-forget",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [ide.extension, path.join(root, "tests/fixtures/park-bridge.ts")],
      tools: ["read", "write", "delete", "subagent", "park", "restore", "herdr_park_fixture"],
      timeoutMs: 90000,
      conversation: [
        calls(launch),
        calls(["park", "park", { terminal: "herdr:laptop/t7" }]),
        calls(["show", "read", { path: "herdr:parked/pk-1a2b3c4d" }]),
        calls(["forget", "delete", { path: "herdr:parked/pk-1a2b3c4d" }]),
        calls(["list", "read", { path: "herdr:" }]),
        calls(["state", "herdr_park_fixture", {}]),
        assistantMessage([text("Forgot the bookmark.", once)]),
      ],
    }).run("Forget the parked research helper.");
    await ide.record(result.artifacts.directory);

    expect(getToolExecution(result, "show").isError).toBe(false);
    expect(getToolResultText(result, "show")).toContain("pk-1a2b3c4d");
    expect(getToolResultText(result, "show")).toContain("Find how GPUI shows tooltips.");
    expect(getToolExecution(result, "forget").isError).toBe(false);
    expect(getToolResultText(result, "forget")).toContain("pk-1a2b3c4d");
    expect(getToolResultText(result, "list")).not.toContain("pk-1a2b3c4d");
    const state = getToolExecutionDetails(getToolExecution(result, "state")) as FixtureState;
    expect(state.forgotten).toEqual(["pk-1a2b3c4d"]);
    expect(state.bookmark).toBeNull();
  });
}, 120000);
