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
      const stop = content.includes("final-result")
        ? "final"
        : content.includes("waiting-for-ci")
          ? "waiting"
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
  const arrived = (reply: string) =>
    trace.find(
      (event) =>
        event.type === "message_end" &&
        event.event?.message?.customType === "herdr-replica" &&
        JSON.stringify(event.event.message.content).includes(reply),
    )?.sequence ?? Number.NaN;
  const quiet = arrived("waiting-for-ci");
  const final = arrived("final-result");
  const requests = trace.filter((event) => event.type === "provider_request");
  // The original was idle when the quiet notice arrived, and no request ran until the final stop.
  expect(requests.filter((event) => event.sequence < quiet)).toHaveLength(3);
  expect(requests.filter((event) => event.sequence > quiet && event.sequence < final)).toHaveLength(
    0,
  );
  const settled = trace.filter((event) => event.type === "agent_settled");
  expect(
    settled.some((event) => event.sequence > requests[2].sequence && event.sequence < quiet),
  ).toBe(true);

  const prompts = result.providerRequests.map((request) => JSON.stringify(request));
  expect(prompts).toHaveLength(4);
  expect(prompts[3].indexOf("reply: waiting-for-ci")).toBeGreaterThan(-1);
  expect(prompts[3].indexOf("reply: waiting-for-ci")).toBeLessThan(
    prompts[3].indexOf("reply: final-result"),
  );
}, 90000);

// Contract: a quiet stop that arrives during a running turn does not steer it, and it still reaches the
// next model request ahead of a later stop that steers the same turn.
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
