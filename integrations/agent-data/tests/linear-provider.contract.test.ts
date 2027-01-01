import { describe, expect, it } from "vitest";
import { describeTaskProviderContract } from "#agent-data-tests/contract/tasks.ts";
import { FakeLinear } from "#agent-data-tests/fake-linear.ts";
import { expectCode } from "#agent-data-tests/support.ts";
import {
  LinearTaskProvider,
  type LinearOperations,
  type LinearReceipt,
} from "#agent-data/linear/provider.ts";

const open = (statuses = { open: "Backlog", closed: "Done" }) => {
  const linear = new FakeLinear("FAKE");
  const provider = new LinearTaskProvider({ team: "FAKE", operations: linear });
  return { linear, provider, statuses };
};

// The Linear provider keeps the task contract over an in-memory Linear that answers like the
// operations of linear-axi. The integration test runs the same calls against a real workspace.
describeTaskProviderContract(
  "Linear provider",
  () => Promise.resolve({ provider: open().provider, dispose: () => Promise.resolve() }),
  { searchesLabels: false, keepsCommentAuthor: false },
);

/** Gives one answer to every request. */
function answering(receipt: LinearReceipt): LinearOperations {
  const answer = () => Promise.resolve(receipt);
  return { invoke: answer, issues: answer };
}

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

  it("takes the category of a task's status from the issue", async () => {
    const { linear, provider } = open();
    linear.statusTypes = { Shipped: "completed", Duplicate: "duplicate", Blocked: "canceled" };
    const types: Record<string, string | undefined> = {};
    for (const status of ["Shipped", "Duplicate", "Blocked", "Todo"]) {
      const { task } = await provider.create({ title: status, status });
      types[status] = (await provider.get(task.id)).statusType;
    }
    expect(types).toEqual({
      Shipped: "completed",
      Duplicate: "duplicate",
      Blocked: "canceled",
      Todo: undefined,
    });
  });

  it("reads the category the real backend reports for a Duplicate issue", async () => {
    // The shape of a `get_issue` answer on the real workspace (LPT-1880), trimmed to its fields.
    const real = {
      id: "LPT-1880",
      title: "Memory follows the optional integration packaging pattern",
      description: "## Problem\n\nMemory needs the optional packaging pattern.",
      status: "Duplicate",
      statusType: "duplicate",
      labels: ["Improvement"],
      createdAt: "2026-11-25T12:43:22.490Z",
      updatedAt: "2026-11-28T15:11:27.949Z",
      url: "https://linear.app/alexshpunt/issue/LPT-1880/x",
    };
    const provider = new LinearTaskProvider({
      team: "LPT",
      operations: answering({ effect: "applied", data: real }),
    });
    expect(await provider.get("LPT-1880")).toMatchObject({
      status: "Duplicate",
      statusType: "duplicate",
    });
    // A category this code does not know is left out, so that the name decides.
    const unknown = new LinearTaskProvider({
      team: "LPT",
      operations: answering({ effect: "applied", data: { ...real, statusType: "future" } }),
    });
    expect((await unknown.get("LPT-1880")).statusType).toBeUndefined();
  });

  it("leaves the category out when Linear reports none", async () => {
    const { provider } = open();
    const { task } = await provider.create({ title: "No category", status: "Done" });
    const read = await provider.get(task.id);
    expect(read.status).toBe("Done");
    expect(read.statusType).toBeUndefined();
  });

  it("creates and lists within the bound project", async () => {
    const linear = new FakeLinear("FAKE");
    const projects: unknown[] = [];
    const provider = new LinearTaskProvider({
      team: "FAKE",
      project: "project-id",
      operations: {
        invoke: (operation, input) => {
          projects.push(input.project);
          return linear.invoke(operation, input);
        },
        issues: (filter, page) => {
          projects.push(filter.project);
          return linear.issues(filter, page);
        },
      },
    });
    await provider.create({ title: "Scoped" });
    await provider.search("Scoped");
    expect(projects).toEqual(["project-id", "project-id"]);
  });

  it("creates in its team and lists only what Linear returns for it", async () => {
    const { provider } = open();
    const { task } = await provider.create({ title: "Mine" });
    expect(task.id).toBe("FAKE-1");
    expect((await provider.search("mine")).map((found) => found.id)).toEqual(["FAKE-1"]);
  });
});
