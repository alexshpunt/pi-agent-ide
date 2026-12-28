import { expect, test } from "vitest";
import { validateRoute, type RunEvent } from "#capabilities/validation.ts";

interface Call {
  tool: string;
  args: Record<string, unknown>;
  result?: RunEvent["result"];
  isError?: boolean;
}

function executions(calls: Call[], mode: string): RunEvent[] {
  const parent = mode === "codemode" ? "script" : undefined;
  const events: RunEvent[] = calls.flatMap((call, index) => [
    {
      type: "tool_execution_start",
      toolCallId: String(index),
      parentToolCallId: parent,
      toolName: call.tool,
      args: call.args,
    },
    {
      type: "tool_execution_end",
      toolCallId: String(index),
      toolName: call.tool,
      isError: call.isError ?? false,
      result: call.result,
    },
  ]);
  return parent
    ? [
        { type: "tool_execution_start", toolCallId: parent, toolName: "codemode" },
        ...events,
        { type: "tool_execution_end", toolCallId: parent, toolName: "codemode", isError: false },
      ]
    : events;
}

for (const mode of ["direct", "codemode"]) {
  test(`${mode} matches unordered Read views against regex requirements without changing events`, () => {
    const task = {
      steps: [
        {
          tool: "read",
          args: { path: "task.txt", limit: 3, views: [/^sequence(?::|$)/u, "anchors"] },
        },
      ],
    };
    const args = {
      path: "task.txt",
      limit: 3,
      views: ["anchors", "sequence:duration=0.2,interval=0.1", "ast"],
    };
    const events = executions([{ tool: "read", args }], mode);
    const original = structuredClone(events);
    expect(validateRoute(task, events, mode).passed).toBe(true);
    expect(events).toEqual(original);
    for (const changed of [
      { ...args, views: ["anchors", "image"] },
      { ...args, views: ["sequence:duration=0.2,interval=0.1"] },
      { ...args, views: undefined },
      { ...args, path: "other.txt" },
      { ...args, limit: 4 },
    ]) {
      expect(
        validateRoute(task, executions([{ tool: "read", args: changed }], mode), mode).passed,
      ).toBe(false);
    }
  });
}
