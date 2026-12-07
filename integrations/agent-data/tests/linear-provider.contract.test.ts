import { describe, expect, it } from "vitest";
import { describeTaskProviderContract } from "#agent-data-tests/contract/tasks.ts";
import { FakeLinear } from "#agent-data-tests/fake-linear.ts";
import { expectCode } from "#agent-data-tests/support.ts";
import { LinearTaskProvider } from "#agent-data/linear/provider.ts";

const open = (statuses = { open: "Backlog", closed: "Done" }) => {
  const linear = new FakeLinear("FAKE");
  const provider = new LinearTaskProvider({ team: "FAKE", operations: linear });
  return { linear, provider, statuses };
};

// The Linear provider keeps the task contract over an in-memory Linear that answers like the
// backend of pi-agent-linear. The integration test runs the same calls against a real workspace.
describeTaskProviderContract(
  "Linear provider",
  () => Promise.resolve({ provider: open().provider, dispose: () => Promise.resolve() }),
  { searchesLabels: false, keepsCommentAuthor: false },
);

describe("Linear provider failures", () => {
  it("reports a service failure with its effect and a stable code", async () => {
    const { linear, provider } = open();
    linear.failNext = { effect: "unknown", error: "LINEAR_AXI_FAILED" };
    await expect(provider.create({ title: "x" })).rejects.toMatchObject({
      code: "AGENT_DATA_UNAVAILABLE",
      effect: "unknown",
    });
    linear.failNext = { effect: "not-applied", error: "LINEAR_AUTH_REQUIRED" };
    await expectCode(provider.get("FAKE-1"), "AGENT_DATA_UNAUTHORIZED");
    linear.failNext = { effect: "not-applied", error: "LINEAR_INVALID_OPERATION_INPUT" };
    await expectCode(provider.list(), "AGENT_DATA_REQUEST_FAILED");
    expect((await provider.list()).tasks).toEqual([]);
  });

  it("changes nothing for an update that alters nothing", async () => {
    const { linear, provider } = open();
    const { task } = await provider.create({ title: "Same", labels: ["a"] });
    const before = linear.calls.length;
    const result = await provider.update(task.id, {
      title: "Same",
      labels: ["a"],
      status: "backlog",
    });
    expect(result.task).toEqual(task);
    expect(linear.calls.slice(before)).toEqual(["get_issue"]);
  });

  it("tells the category of a task's status, by the team's workflow", async () => {
    const { linear, provider } = open();
    linear.statuses = [
      { id: "1", name: "Todo", type: "unstarted" },
      { id: "2", name: "Shipped", type: "completed" },
      { id: "3", name: "Duplicate", type: "canceled" },
    ];
    const { task: shipped } = await provider.create({ title: "A", status: "Shipped" });
    const { task: duplicate } = await provider.create({ title: "B", status: "duplicate" });
    const { task: todo } = await provider.create({ title: "C", status: "Todo" });
    expect((await provider.get(shipped.id)).statusType).toBe("completed");
    expect((await provider.get(duplicate.id)).statusType).toBe("canceled");
    expect((await provider.get(todo.id)).statusType).toBe("unstarted");
    // The workflow is read once and reused.
    expect(linear.calls.filter((call) => call === "list_issue_statuses")).toHaveLength(1);
  });

  it("leaves the category out when Linear cannot tell it", async () => {
    const { provider } = open();
    const { task } = await provider.create({ title: "No workflow", status: "Done" });
    const read = await provider.get(task.id);
    expect(read.status).toBe("Done");
    expect(read.statusType).toBeUndefined();
  });

  it("creates and lists within the bound project", async () => {
    const linear = new FakeLinear("FAKE");
    const inputs: Array<{ operation: string; input: Readonly<Record<string, unknown>> }> = [];
    const provider = new LinearTaskProvider({
      team: "FAKE",
      project: "project-id",
      operations: {
        invoke: (operation, input) => {
          inputs.push({ operation, input });
          return linear.invoke(operation, input);
        },
      },
    });
    await provider.create({ title: "Scoped" });
    await provider.search("Scoped");
    expect(inputs.map(({ operation, input }) => [operation, input.project])).toEqual([
      ["save_issue", "project-id"],
      ["list_issues", "project-id"],
    ]);
  });

  it("creates in its team and lists only what Linear returns for it", async () => {
    const { provider } = open();
    const { task } = await provider.create({ title: "Mine" });
    expect(task.id).toBe("FAKE-1");
    expect((await provider.search("mine")).map((found) => found.id)).toEqual(["FAKE-1"]);
  });
});
