import { describe, expect, it } from "vitest";
import { registerCheckpoint } from "#herdr/checkpoint.ts";

function setup(
  branch: unknown[],
  snapshot: () => unknown = () => ({ helpers: [] }),
  entries = branch,
) {
  let handler: (event: unknown) => void = () => {};
  const written: { type: string; data: unknown }[] = [];
  const pi = {
    events: {
      on: (_name: string, callback: (event: unknown) => void) => {
        handler = callback;
      },
    },
    appendEntry: (type: string, data: unknown) => written.push({ type, data }),
  };
  const ctx = { sessionManager: { getBranch: () => branch, getEntries: () => entries } };
  registerCheckpoint(pi as never, { snapshot } as never);
  return {
    request: (capability = false) =>
      handler({
        ctx,
        compactionId: "compact",
        ...(capability ? { archivesOtherBranches: true } : {}),
      }),
    written,
  };
}

describe("Herdr checkpoint writer", () => {
  it("covers only owned message records on the current branch and commits complete state", () => {
    const fixture = setup([
      { id: "stop", type: "custom_message", customType: "herdr-replica", details: {} },
      { id: "transfer", type: "custom_message", customType: "herdr-ownership", details: {} },
      { id: "other", type: "custom", customType: "another-extension" },
    ]);
    fixture.request();
    expect(fixture.written).toHaveLength(1);
    expect(fixture.written[0]).toMatchObject({
      type: "pi-compact:checkpoint",
      data: {
        version: 1,
        owner: "herdr",
        covers: ["stop", "transfer"],
        state: {
          replica: { helpers: [] },
          wait: { open: [], closed: [] },
          recovery: { recovery: [], tool: [], wakeFailures: [] },
          ownership: { receipts: [] },
        },
      },
    });
  });

  it("does not claim records from another branch", () => {
    const branch = [{ id: "local", type: "custom_message", customType: "herdr-replica" }];
    const entries = [
      ...branch,
      { id: "other", type: "custom_message", customType: "herdr-replica" },
    ];
    const fixture = setup(branch, undefined, entries);
    fixture.request();
    expect(fixture.written[0]).toMatchObject({ data: { covers: ["local"] } });
  });

  it("keeps transferred helper reports available when switching branches", () => {
    const transfer = {
      id: "gain",
      type: "custom",
      customType: "herdr-ownership-transfer",
      data: { target: { terminal: "transferred" } },
    };
    const branch = [
      {
        id: "transferred-stop",
        type: "custom_message",
        customType: "herdr-replica",
        details: { terminal: "transferred", ownershipEpoch: { revision: 1 } },
      },
      {
        id: "ordinary-stop",
        type: "custom_message",
        customType: "herdr-replica",
        details: { terminal: "ordinary", ownershipEpoch: { revision: 0 } },
      },
    ];
    const fixture = setup(branch, undefined, [transfer, ...branch]);
    fixture.request();
    expect(fixture.written[0]).toMatchObject({ data: { covers: ["ordinary-stop"] } });
  });

  it("folds session-wide records only when branch archival is guaranteed", () => {
    const branch = [
      {
        id: "transfer",
        type: "custom",
        customType: "herdr-ownership-transfer",
        data: { target: { terminal: "helper" } },
      },
      {
        id: "stop",
        type: "custom_message",
        customType: "herdr-replica",
        details: { terminal: "helper", ownershipEpoch: { revision: 1 } },
      },
      ...[
        "herdr-helper-active",
        "herdr-helper-wake-reset",
        "herdr-helper-identity",
        "herdr-replica-closed",
      ].map((customType, index) => ({ id: `event-${index}`, type: "custom", customType })),
    ];
    const fixture = setup(branch);
    fixture.request(true);
    expect(fixture.written[0]).toMatchObject({ data: { covers: branch.map((entry) => entry.id) } });
  });

  it("does not commit partial state when snapshot construction fails", () => {
    const fixture = setup([], () => {
      throw new Error("snapshot failed");
    });
    expect(fixture.request).toThrow("snapshot failed");
    expect(fixture.written).toEqual([]);
  });
});
