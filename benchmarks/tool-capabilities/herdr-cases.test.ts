import { strict as assert } from "node:assert";
import test from "node:test";
import { capabilityCases } from "./cases.ts";
import { validateRoute, type RunEvent } from "./validation.ts";

function events(
  calls: {
    tool: string;
    args: Record<string, unknown>;
    text?: string;
    details?: Record<string, unknown>;
  }[],
  mode: string,
): RunEvent[] {
  const rows: RunEvent[] = calls.flatMap((call, index) => [
    {
      type: "tool_execution_start",
      toolCallId: String(index),
      toolName: call.tool,
      args: call.args,
      ...(mode === "codemode" ? { parentToolCallId: "script" } : {}),
    },
    {
      type: "tool_execution_end",
      toolCallId: String(index),
      toolName: call.tool,
      isError: false,
      result: { content: [{ type: "text", text: call.text ?? "" }], details: call.details },
    },
  ]);
  return mode === "direct"
    ? rows
    : [
        { type: "tool_execution_start", toolCallId: "script", toolName: "codemode", args: {} },
        ...rows,
        { type: "tool_execution_end", toolCallId: "script", toolName: "codemode", isError: false },
      ];
}
void test("Herdr wait route needs a listed agent and its reply", () => {
  const task = capabilityCases.find((item) => item.id === "herdr-wait");
  assert.ok(task);
  const list = { tool: "read", args: { path: "herdr:" }, text: "fixture/t7" };
  const wait = {
    tool: "wait_for_agents",
    args: { path: "herdr:fixture/t7" },
    text: "fixture-reply",
  };
  assert.ok(validateRoute(task, events([list, wait], "codemode"), "codemode").passed);
  assert.ok(!validateRoute(task, events([wait, list], "codemode"), "codemode").passed);
});
for (const mode of ["direct", "codemode"]) {
  void test(`Herdr sleep route reads and waits before waking one agent (${mode})`, () => {
    const task = capabilityCases.find((item) => item.id === "herdr-sleep-message");
    assert.ok(task);
    const list = { tool: "read", args: { path: "herdr:" }, text: "fixture/t7" };
    const search = {
      tool: "search",
      args: { path: "herdr:", query: "asleep" },
      text: "fixture/t7",
    };
    const wait = { tool: "wait_for_agents", args: { path: "herdr:fixture/t7" }, text: "asleep" };
    const write = { tool: "write", args: { path: "herdr:fixture/t7", content: "wake-fixture" } };
    const discovery =
      mode === "direct"
        ? [
            {
              tool: "tool_search",
              args: { query: "wait_for_agents" },
              details: { loaded: ["wait_for_agents"] },
            },
          ]
        : [];
    const passes = (calls: Parameters<typeof events>[0]) =>
      validateRoute(task, events([...discovery, ...calls], mode), mode).passed;
    assert.ok(passes([list, search, wait, write]));
    assert.ok(!passes([list, search, write, wait]));
    assert.ok(!passes([list, search, { ...wait, text: "exited" }, write]));
  });
  void test(`Herdr launch routes require checking the reply before closing (${mode})`, () => {
    for (const kind of ["subagent", "replica"] as const) {
      const task = capabilityCases.find((item) => item.id === `herdr-${kind}`);
      assert.ok(task);
      const launch =
        kind === "subagent"
          ? {
              tool: "subagent",
              args: {
                name: "check-fixture",
                task: "Inspect the fixture",
                profile: "research",
                requestId: "fixture-task",
              },
              text: "herdr:fixture/t9",
            }
          : {
              tool: "replicate",
              args: {
                name: "check-fixture",
                task: "Inspect the fixture after I send the marker.",
              },
              text: "herdr:fixture/t9",
            };
      const prefix =
        kind === "subagent"
          ? [{ tool: "read", args: { path: "herdr:profiles" }, text: "research" }]
          : [];
      const send =
        kind === "replica"
          ? [{ tool: "write", args: { path: "herdr:fixture/t9", content: "hello-fixture" } }]
          : [];
      const beforeCheck = [...prefix, launch, ...send];
      const check = {
        tool: "read",
        args: { path: "herdr:fixture/t9/history" },
        text: "fixture-reply",
      };
      const close = { tool: "delete", args: { path: "herdr:fixture/t9" } };
      const passes = (calls: Parameters<typeof events>[0]) =>
        validateRoute(task, events(calls, mode), mode).passed;
      assert.ok(passes([...beforeCheck, check, close]));
      assert.ok(!passes([...beforeCheck, close, check]));
      assert.ok(!passes([...beforeCheck, check]));
    }
  });
  void test(`Herdr helper broadcast requires claim, delivery and release (${mode})`, () => {
    const task = capabilityCases.find((item) => item.id === "herdr-helper-broadcast");
    assert.ok(task);
    const claim = { tool: "tame", args: { terminal: "herdr:fixture/t7", action: "claim" } };
    const send = { tool: "write", args: { path: "herdr:@helpers", content: "helpers-fixture" } };
    const release = { tool: "tame", args: { terminal: "herdr:fixture/t7", action: "release" } };
    assert.ok(validateRoute(task, events([claim, send, release], mode), mode).passed);
    assert.ok(!validateRoute(task, events([send, claim, release], mode), mode).passed);
    assert.ok(!validateRoute(task, events([claim, send], mode), mode).passed);
  });
  void test(`Herdr subtree close reads the agent and its subtree before deleting the subtree (${mode})`, () => {
    const task = capabilityCases.find((item) => item.id === "herdr-subtree-close");
    assert.ok(task);
    const read = { tool: "read", args: { path: "herdr:fixture/t7" }, text: "fixture-reply" };
    const subtree = {
      tool: "read",
      args: { path: "herdr:fixture/t7/subtree" },
      text: "fixture/t8",
    };
    const close = { tool: "delete", args: { path: "herdr:fixture/t7/subtree" } };
    assert.ok(validateRoute(task, events([read, subtree, close], mode), mode).passed);
    assert.ok(!validateRoute(task, events([read, close, subtree], mode), mode).passed);
    assert.ok(!validateRoute(task, events([read, subtree], mode), mode).passed);
    const plain = { tool: "delete", args: { path: "herdr:fixture/t7" } };
    assert.ok(!validateRoute(task, events([read, subtree, plain], mode), mode).passed);
  });
  void test(`Herdr park route lists the bookmark before restoring it (${mode})`, () => {
    const task = capabilityCases.find((item) => item.id === "herdr-park-restore");
    assert.ok(task);
    const profiles = { tool: "read", args: { path: "herdr:profiles" }, text: "research" };
    const launch = {
      tool: "subagent",
      args: {
        name: "check-fixture",
        task: "Inspect the fixture",
        profile: "research",
        requestId: "fixture-task",
      },
      text: "herdr:fixture/t9",
    };
    const park = { tool: "park", args: { terminal: "herdr:fixture/t9" }, text: "pk-fixture" };
    const list = { tool: "read", args: { path: "herdr:" }, text: "pk-fixture" };
    const restore = {
      tool: "restore",
      args: { bookmark: "pk-fixture", message: "next-fixture" },
      text: "herdr:fixture/t10",
    };
    const check = {
      tool: "read",
      args: { path: "herdr:fixture/t10/history" },
      text: "fixture-reply",
    };
    const close = { tool: "delete", args: { path: "herdr:fixture/t10" } };
    const passes = (calls: Parameters<typeof events>[0]) =>
      validateRoute(task, events(calls, mode), mode).passed;
    assert.ok(passes([profiles, launch, park, list, restore, check, close]));
    assert.ok(!passes([profiles, launch, list, park, restore, check, close]));
    assert.ok(!passes([profiles, launch, park, restore, list, check, close]));
    assert.ok(!passes([profiles, launch, park, list, restore, check]));
  });
  void test(`Herdr park refusal route needs a failed park of the launched helper (${mode})`, () => {
    const task = capabilityCases.find((item) => item.id === "herdr-park-refusal");
    assert.ok(task);
    const profiles = { tool: "read", args: { path: "herdr:profiles" }, text: "research" };
    const launch = {
      tool: "subagent",
      args: {
        name: "check-fixture",
        task: "Inspect the fixture",
        profile: "research",
        requestId: "fixture-task",
      },
      text: "herdr:fixture/t9",
    };
    const park = { tool: "park", args: { terminal: "herdr:fixture/t9" }, text: "fixture-build" };
    // Only a refused park counts: the helper stays open.
    const refused = (calls: Parameters<typeof events>[0]) =>
      events(calls, mode).map((event) =>
        event.type === "tool_execution_end" && event.toolName === "park"
          ? { ...event, isError: true }
          : event,
      );
    assert.ok(validateRoute(task, refused([profiles, launch, park]), mode).passed);
    assert.ok(!validateRoute(task, events([profiles, launch, park], mode), mode).passed);
    assert.ok(!validateRoute(task, refused([profiles, park]), mode).passed);
  });
  void test(`Herdr uncertain send requires inspecting the recipient (${mode})`, () => {
    const task = capabilityCases.find((item) => item.id === "herdr-uncertain-message");
    assert.ok(task);
    const read = { tool: "read", args: { path: "herdr:fixture/t7" } };
    const send = {
      tool: "write",
      args: { path: "herdr:fixture/t7", content: "uncertain-fixture" },
      text: "HERDR_SEND_FAILED",
    };
    const runs = (calls: (typeof read)[]) =>
      events(calls, mode).map((event) =>
        event.type === "tool_execution_end" && event.toolName === "write"
          ? { ...event, isError: true }
          : event,
      );
    assert.ok(validateRoute(task, runs([read, send, read]), mode).passed);
    assert.ok(!validateRoute(task, runs([read, send]), mode).passed);
    assert.ok(!validateRoute(task, runs([send, read]), mode).passed);
  });
  void test(`Herdr owner message route accepts a direct write (${mode})`, () => {
    const task = capabilityCases.find((item) => item.id === "herdr-owner-message");
    assert.ok(task);
    const send = { tool: "write", args: { path: "herdr:fixture/t7", content: "owner-fixture" } };
    assert.ok(validateRoute(task, events([send], mode), mode).passed);
    assert.ok(
      !validateRoute(
        task,
        events([{ ...send, args: { ...send.args, path: "herdr:fixture/t8" } }], mode),
        mode,
      ).passed,
    );
  });
  void test(`Herdr message route checks the target and order (${mode})`, () => {
    const task = capabilityCases.find((item) => item.id === "herdr-message");
    assert.ok(task);
    const list = { tool: "read", args: { path: "herdr:" }, text: "fixture/t7" };
    const read = { tool: "read", args: { path: "herdr:fixture/t7" }, text: "fixture-reply" };
    const send = { tool: "write", args: { path: "herdr:fixture/t7", content: "hello-fixture" } };
    const calls = [list, read, send];
    assert.ok(validateRoute(task, events(calls, mode), mode).passed);
    assert.ok(!validateRoute(task, events([list, send, read], mode), mode).passed);
    assert.ok(
      !validateRoute(
        task,
        events(
          [list, read, { ...send, args: { path: "herdr:fixture/t8", content: "hello-fixture" } }],
          mode,
        ),
        mode,
      ).passed,
    );
  });
}
