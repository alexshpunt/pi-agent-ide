import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const once = { chunks: { kind: "fixed" as const, size: Number.MAX_SAFE_INTEGER } };
const call = (id: string, name: string, args: Record<string, unknown>) =>
  assistantMessage([toolCall({ id, name, arguments: args, ...once })], { stopReason: "toolUse" });

test("capability bridge supports agent resource and launch routes", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "lpt-1878-herdr-matrix-"));
  try {
    const root = process.cwd();
    const result = await new PiIntegrationTest({
      testName: "herdr-capability-fixture",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [
        path.join(root, "src/pi-agent-ide.ts"),
        path.join(root, "integrations/herdr/src/index.ts"),
        path.join(root, "benchmarks/tool-capabilities/herdr-fixture.ts"),
      ],
      tools: [
        "read",
        "write",
        "delete",
        "park",
        "replicate",
        "restore",
        "subagent",
        "tame",
        "wait_for_agents",
      ],
      timeoutMs: 90000,
      conversation: [
        call("owner-send", "write", { path: "herdr:fixture/t7", content: "owner-fixture" }),
        call("list", "read", { path: "herdr:" }),
        call("read", "read", { path: "herdr:fixture/t7" }),
        call("wait", "wait_for_agents", { path: "herdr:fixture/t7" }),
        call("send", "write", { path: "herdr:fixture/t7", content: "hello-fixture" }),
        call("uncertain", "write", { path: "herdr:fixture/t7", content: "uncertain-fixture" }),
        call("inspect-uncertain", "read", { path: "herdr:fixture/t7" }),
        call("broadcast", "write", { path: "herdr:fixture", content: "broadcast-fixture" }),
        call("claim", "tame", { terminal: "herdr:fixture/t7", action: "claim" }),
        call("helper-broadcast", "write", { path: "herdr:@helpers", content: "helpers-fixture" }),
        call("release", "tame", { terminal: "herdr:fixture/t7", action: "release" }),
        call("profiles", "read", { path: "herdr:profiles" }),
        call("sub", "subagent", {
          name: "check-fixture",
          task: "Inspect the fixture",
          profile: "research",
        }),
        call("close-sub", "delete", { path: "herdr:fixture/t9" }),
        call("rep", "replicate", { name: "check-fixture", task: "Inspect the fixture" }),
        call("send-rep", "write", { path: "herdr:fixture/t9", content: "hello-fixture" }),
        call("close-rep", "delete", { path: "herdr:fixture/t9" }),
        assistantMessage([text("Done", once)]),
      ],
    }).run("Exercise the Herdr capability fixture.");
    for (const id of [
      "owner-send",
      "list",
      "read",
      "send",
      "inspect-uncertain",
      "broadcast",
      "claim",
      "helper-broadcast",
      "release",
      "profiles",
      "sub",
      "close-sub",
      "rep",
      "send-rep",
      "close-rep",
      "wait",
    ])
      expect(getToolExecution(result, id).isError, id).toBe(false);
    expect(getToolExecution(result, "uncertain").isError).toBe(true);
    expect(getToolResultText(result, "uncertain")).toContain("HERDR_SEND_FAILED");
    expect(getToolResultText(result, "read")).toContain("fixture-build");
    expect(getToolResultText(result, "wait")).toContain("fixture-build");
    expect(await readFile(path.join(cwd, "herdr-journal.txt"), "utf8")).toBe(
      'send:fixture/t7:owner-fixture\nsend:fixture/t7:hello-fixture\nsend:fixture/t7:uncertain-fixture\nsend:fixture/t7:<hc from="fixture/t0 fixture-sender">broadcast-fixture</hc>\nsend:fixture/t7:<hc from="fixture/t0 fixture-sender">helpers-fixture</hc>\nsubagent:check-fixture:research\nremove:fixture/t9\nreplicate:check-fixture\nsend:fixture/t9:hello-fixture\nremove:fixture/t9\n',
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);
test("capability bridge refuses a delete with live children and closes the subtree", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "lpt-2323-herdr-tree-"));
  try {
    await writeFile(path.join(cwd, "tree-fixture.txt"), "tree\n");
    const root = process.cwd();
    const result = await new PiIntegrationTest({
      testName: "herdr-capability-subtree",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [
        path.join(root, "src/pi-agent-ide.ts"),
        path.join(root, "integrations/herdr/src/index.ts"),
        path.join(root, "benchmarks/tool-capabilities/herdr-fixture.ts"),
      ],
      tools: ["read", "delete"],
      timeoutMs: 90000,
      conversation: [
        call("read", "read", { path: "herdr:fixture/t7" }),
        call("refused", "delete", { path: "herdr:fixture/t7" }),
        call("subtree", "read", { path: "herdr:fixture/t7/subtree" }),
        call("close", "delete", { path: "herdr:fixture/t7/subtree" }),
        assistantMessage([text("Done", once)]),
      ],
    }).run("Close the fixture agent and what it owns.");
    expect(getToolResultText(result, "refused")).toContain("HERDR_DELETE_HAS_CHILDREN");
    expect(getToolResultText(result, "refused")).toContain("fixture/t8");
    expect(getToolResultText(result, "subtree")).toContain("fixture/t8");
    expect(getToolExecution(result, "close").isError).toBe(false);
    expect(await readFile(path.join(cwd, "herdr-journal.txt"), "utf8")).toBe(
      "remove:fixture/t8\nremove:fixture/t7\n",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);
test("capability bridge parks a helper, lists its bookmark and restores it", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "lpt-2332-herdr-park-"));
  try {
    const root = process.cwd();
    const result = await new PiIntegrationTest({
      testName: "herdr-capability-park",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [
        path.join(root, "src/pi-agent-ide.ts"),
        path.join(root, "integrations/herdr/src/index.ts"),
        path.join(root, "benchmarks/tool-capabilities/herdr-fixture.ts"),
      ],
      tools: ["read", "delete", "park", "restore", "subagent"],
      timeoutMs: 90000,
      conversation: [
        call("sub", "subagent", {
          name: "check-fixture",
          task: "Inspect the fixture",
          profile: "research",
        }),
        call("park", "park", { terminal: "herdr:fixture/t9" }),
        call("list", "read", { path: "herdr:" }),
        call("restore", "restore", { bookmark: "pk-fixture", message: "next-fixture" }),
        call("close", "delete", { path: "herdr:fixture/t10" }),
        assistantMessage([text("Done", once)]),
      ],
    }).run("Park the fixture helper and restore it.");
    for (const id of ["sub", "park", "list", "restore", "close"])
      expect(getToolExecution(result, id).isError, id).toBe(false);
    expect(getToolResultText(result, "park")).toContain("pk-fixture");
    expect(getToolResultText(result, "list")).toContain("pk-fixture");
    expect(getToolResultText(result, "restore")).toContain("herdr:fixture/t10");
    expect(await readFile(path.join(cwd, "herdr-journal.txt"), "utf8")).toBe(
      "subagent:check-fixture:research\npark:fixture/t9\nrestore:pk-fixture:next-fixture\nremove:fixture/t10\n",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);
test("capability bridge refuses to park a helper with a pending command", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "lpt-2332-herdr-busy-"));
  try {
    await writeFile(path.join(cwd, "busy-fixture.txt"), "busy\n");
    const root = process.cwd();
    const result = await new PiIntegrationTest({
      testName: "herdr-capability-park-refusal",
      artifactsDir: testArtifactsDir(import.meta.filename),
      cwd,
      isolateUserResources: true,
      rawMode: false,
      extensions: [
        path.join(root, "src/pi-agent-ide.ts"),
        path.join(root, "integrations/herdr/src/index.ts"),
        path.join(root, "benchmarks/tool-capabilities/herdr-fixture.ts"),
      ],
      tools: ["read", "park", "subagent"],
      timeoutMs: 90000,
      conversation: [
        call("sub", "subagent", {
          name: "check-fixture",
          task: "Inspect the fixture",
          profile: "research",
        }),
        call("park", "park", { terminal: "herdr:fixture/t9" }),
        assistantMessage([text("Done", once)]),
      ],
    }).run("Park the fixture helper.");
    expect(getToolExecution(result, "park").isError).toBe(true);
    expect(getToolResultText(result, "park")).toContain("fixture-build");
    expect(await readFile(path.join(cwd, "herdr-journal.txt"), "utf8")).toBe(
      "subagent:check-fixture:research\n",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 120000);
