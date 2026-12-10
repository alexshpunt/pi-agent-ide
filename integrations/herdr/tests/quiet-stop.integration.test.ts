import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import {
  assistantMessage,
  PiIntegrationTest,
  testArtifactsDir,
  text,
  toolCall,
  type PiRun,
} from "pi-coding-agent-test/base";
import { expect, test } from "vitest";
import { currentIde } from "./fixtures/current-ide.ts";

const root = path.dirname(import.meta.dirname);
const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };
const call = (id: string, name: string, args: Record<string, unknown>) =>
  assistantMessage([toolCall({ id, name, arguments: args, ...once })], { stopReason: "toolUse" });
const launch = call("rep", "replicate", { name: "ci-helper", task: "Fix CI and report." });
// The first stop waits for the helper's own CI watcher; the second has nothing pending.
const steps = (quietMs: number, finalMs: number) => [
  { afterMs: quietMs, status: "done", reply: "waiting-for-ci", pending: "shell" },
  { afterMs: finalMs, status: "done", reply: "final-result", pending: "none" },
];

type Entry = {
  type: string;
  customType?: string;
  content?: unknown;
  display?: boolean;
  details?: { quiet?: boolean };
};
type TraceEvent = {
  type: string;
  sequence: number;
  event?: { message?: { customType?: string; content?: unknown } };
};

function notices(result: PiRun) {
  const snapshot = result.traceEvents.findLast((event) => event.type === "session_snapshot");
  const branch = (snapshot?.branch ?? []) as Entry[];
  return branch
    .filter((entry) => entry.type === "custom_message" && entry.customType === "herdr-replica")
    .map((entry) => {
      const content = String(entry.content);
      expect(entry.display).toBe(false);
      const stop = content.includes("final-result")
        ? "final"
        : content.includes("waiting-for-ci")
          ? "waiting"
          : content.includes("still-building")
            ? "waiting again"
            : "other";
      return { stop, quiet: entry.details?.quiet === true };
    });
}

async function run(testName: string, conversation: ReturnType<typeof call>[]) {
  const ide = await currentIde();
  await mkdir(path.join(root, ".tmp"), { recursive: true });
  const cwd = await mkdtemp(path.join(root, ".tmp", `herdr-${testName}-`));
  try {
    const result = await new PiIntegrationTest({
      testName,
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      extensions: [ide.extension, path.join(root, "tests/fixtures/quiet-stop-bridge.ts")],
      tools: ["replicate", "herdr_quiet_fixture"],
      timeoutMs: 60000,
      conversation,
    }).run("Delegate the CI fix to a replica.");
    await ide.record(result.artifacts.directory);
    return result;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

// Contract: a stop that waits for the helper's own wake source joins the idle original's context
// without a turn; the helper's next stop that needs the original wakes it with both notices in order.
test("a quiet stop does not wake the idle original and its next stop does", async () => {
  const result = await run("herdr-quiet-idle", [
    launch,
    call("script", "herdr_quiet_fixture", { steps: steps(1500, 8000) }),
    assistantMessage([text("Working on my own block.", once)]),
    assistantMessage([text("Got the final result.", once)]),
  ]);

  expect(notices(result)).toEqual([
    { stop: "waiting", quiet: true },
    { stop: "final", quiet: false },
  ]);
  const trace = result.traceEvents as readonly TraceEvent[];
  // Both notices arrived after the original settled: its first run ended before either stop.
  const firstSnapshot = trace.find((event) => event.type === "session_snapshot") as
    | { branch?: Entry[] }
    | undefined;
  expect(firstSnapshot?.branch?.some((entry) => entry.customType === "herdr-replica")).toBe(false);
  // Only one more run started, and the final stop started it: the quiet stop added no turn.
  const starts = trace.filter((event) => event.type === "agent_start");
  expect(starts).toHaveLength(2);
  const trigger = trace.find(
    (event) => event.type === "message_end" && event.sequence > starts[1].sequence,
  );
  expect(trigger?.event?.message?.customType).toBe("herdr-replica");
  expect(JSON.stringify(trigger?.event?.message?.content)).toContain("final-result");

  const prompts = result.providerRequests.map((request) => JSON.stringify(request));
  expect(prompts).toHaveLength(4);
  expect(prompts[3].indexOf("reply: waiting-for-ci")).toBeGreaterThan(-1);
  expect(prompts[3].indexOf("reply: waiting-for-ci")).toBeLessThan(
    prompts[3].indexOf("reply: final-result"),
  );
}, 90000);

// Contract: a quiet stop that arrives during a running turn reaches the next model request ahead of a
// later stop that steers the same turn. The delivery options themselves are asserted in replicate.test.ts.
test("a quiet stop during a running turn keeps its order before a later waking stop", async () => {
  const result = await run("herdr-quiet-busy", [
    launch,
    call("script", "herdr_quiet_fixture", { steps: steps(1500, 6000), holdMs: 11000 }),
    assistantMessage([text("Got the final result.", once)]),
  ]);

  expect(notices(result)).toEqual([
    { stop: "waiting", quiet: true },
    { stop: "final", quiet: false },
  ]);
  const prompts = result.providerRequests.map((request) => JSON.stringify(request));
  expect(prompts).toHaveLength(3);
  expect(prompts[2].indexOf("reply: waiting-for-ci")).toBeGreaterThan(-1);
  expect(prompts[2].indexOf("reply: waiting-for-ci")).toBeLessThan(
    prompts[2].indexOf("reply: final-result"),
  );
}, 90000);

// Contract: after several quiet stops, the stop that reports `Status: done` wakes the idle original,
// even though the helper's own watcher is still registered as a wake source.
test("a reply that reports done wakes the idle original after repeated quiet stops", async () => {
  const result = await run("herdr-quiet-done", [
    launch,
    call("script", "herdr_quiet_fixture", {
      steps: [
        { afterMs: 1500, status: "done", reply: "waiting-for-ci", pending: "shell" },
        { afterMs: 5000, status: "done", reply: "still-building", pending: "shell" },
        { afterMs: 9000, status: "done", reply: "Status: done. final-result", pending: "shell" },
      ],
    }),
    assistantMessage([text("Working on my own block.", once)]),
    assistantMessage([text("Got the final result.", once)]),
  ]);

  expect(notices(result)).toEqual([
    { stop: "waiting", quiet: true },
    { stop: "waiting again", quiet: true },
    { stop: "final", quiet: false },
  ]);
  const trace = result.traceEvents as readonly TraceEvent[];
  const starts = trace.filter((event) => event.type === "agent_start");
  expect(starts).toHaveLength(2);
  const trigger = trace.find(
    (event) => event.type === "message_end" && event.sequence > starts[1].sequence,
  );
  expect(JSON.stringify(trigger?.event?.message?.content)).toContain("final-result");
}, 90000);
