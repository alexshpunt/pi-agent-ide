import { describe, expect, it } from "vitest";
import {
  parkedAddress,
  parkedLine,
  parkedReply,
  parkedText,
  taskSummary,
  type ParkedItem,
} from "#herdr/parked.ts";
import { replicaAssignment } from "#herdr/replicate.ts";
import { HerdrService, address } from "#herdr/service.ts";
import { subagentAssignment } from "#herdr/subagent.ts";

type Args = Record<string, unknown>;
const NOW = 1_800_000_000_000;
const raw = (extra: Args = {}) => ({
  id: "pk-1a2b3c4d",
  name: "pm",
  state: "parked",
  relation: "subagent",
  parkedAt: NOW - 3 * 3_600_000,
  task: subagentAssignment("pm", "Keep the backlog in order.", false),
  child: {
    session: "sub",
    sessionFile: "/sessions/sub.jsonl",
    folder: "/repo",
    machine: "laptop",
    model: "p/b",
    thinking: "high",
    depth: 1,
  },
  ...extra,
});

/** A bridge that answers each command from `replies` and records the calls. */
function harness(replies: Record<string, (args: Args) => unknown>) {
  const calls: { name: string; args: Args; tracked: boolean }[] = [];
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide({
        version: 1,
        async command(name: string, args: Args) {
          calls.push({ name, args, tracked: false });
          const reply = replies[name]?.(args);
          if (reply instanceof Error) throw reply;
          if (reply === undefined) throw new Error(`unexpected ${name}`);
          return reply;
        },
        async commandTracked(name: string, args: Args) {
          calls.push({ name, args, tracked: true });
          const reply = replies[name]?.(args);
          if (reply instanceof Error) throw reply;
          if (reply === undefined) throw new Error(`unexpected ${name}`);
          return { id: "receipt-1", revision: "1", result: reply };
        },
      });
    },
  };
  return { service: new HerdrService({ events } as never, () => "owner"), calls };
}
const agents = {
  agents: [{ terminal: "laptop/t7", name: "worker", state: "live", status: "working" }],
};

describe("parked bookmarks: addresses and parsing", () => {
  it("names a bookmark by id or name and keeps terminal addresses separate", () => {
    expect(parkedAddress("herdr:parked/pk-1a2b3c4d")).toBe("pk-1a2b3c4d");
    expect(parkedAddress("herdr:parked/pm")).toBe("pm");
    for (const other of [
      "herdr:",
      "herdr:laptop/t7",
      "herdr:parked",
      "herdr:parked/",
      "herdr:parked/a/b",
      "herdr:laptop/t7/history",
    ])
      expect(parkedAddress(other)).toBeUndefined();
    expect(address("herdr:laptop/t7")).toEqual({ terminal: "laptop/t7", history: false });
    // Only read and delete accept a bookmark; every terminal operation refuses it.
    expect(() => address("herdr:parked/pk-1a2b3c4d")).toThrow(/UNSUPPORTED_OPERATION/u);
  });

  it("parses the App's list and rejects a malformed one", () => {
    expect(parkedReply({ items: [raw()] })?.[0]).toMatchObject({
      id: "pk-1a2b3c4d",
      state: "parked",
      child: { session: "sub", folder: "/repo", depth: 1 },
    });
    expect(parkedReply({ items: [] })).toEqual([]);
    expect(parkedReply({})).toBeUndefined();
    expect(parkedReply({ items: [raw({ state: "weird" })] })).toBeUndefined();
    expect(parkedReply({ items: [raw({ relation: "tamed" })] })).toBeUndefined();
    expect(parkedReply({ items: [raw({ child: { folder: "/repo" } })] })).toBeUndefined();
  });

  it("shows a task without the role preamble the launch tools add", () => {
    expect(taskSummary(subagentAssignment("pm", "Keep the backlog in order.", false))).toBe(
      "Keep the backlog in order.",
    );
    expect(taskSummary(replicaAssignment("check", "Check the auth code."))).toBe(
      "Check the auth code.",
    );
    expect(taskSummary(`<hc from="t1 boss">${subagentAssignment("a", "Do X", true)}</hc>`)).toBe(
      "Do X",
    );
    expect(taskSummary("x ".repeat(200), 20).length).toBeLessThanOrEqual(20);
  });

  it("lists id, name, relation, age, model, folder and the first words of the task", () => {
    const line = parkedLine(parkedReply({ items: [raw()] })?.[0] as ParkedItem, NOW);
    for (const part of [
      "pk-1a2b3c4d",
      "pm",
      "subagent",
      "3h",
      "p/b",
      "laptop:/repo",
      "Keep the backlog in order.",
    ])
      expect(line).toContain(part);
  });

  it("shows the terminal of a bookmark the user restored and says tame can claim it", () => {
    const restored = parkedReply({
      items: [raw({ state: "restored-by-user", terminal: "laptop/t12", restoredAt: NOW })],
    })?.[0] as ParkedItem;
    for (const text of [parkedLine(restored, NOW), parkedText(restored, NOW)]) {
      expect(text).toContain("laptop/t12");
      expect(text).toContain("tame");
    }
  });
});

describe("the herdr: listing", () => {
  it("adds a Parked section after the agents, from one extra call", async () => {
    const h = harness({
      "agent.list": () => agents,
      "agent.descendants": () => ({ descendants: [] }),
      "agent.parked": () => ({ items: [raw()] }),
    });
    const lines = (await h.service.listing()).map((entry) => entry.line);
    expect(lines[0]).toContain("laptop/t7");
    expect(lines.slice(1, 3)).toEqual(["", "Parked:"]);
    expect(lines[3]).toContain("pk-1a2b3c4d");
    expect(h.calls.filter((call) => call.name === "agent.parked")).toHaveLength(1);
    const read = await h.service.read("herdr:", 3000);
    expect(read.split("\n")).toHaveLength(lines.length);
  });

  it("marks only agents and bookmarks as search targets, with the read's line numbers", async () => {
    const h = harness({
      "agent.list": () => agents,
      "agent.parked": () => ({ items: [raw()] }),
    });
    const entries = await h.service.listing();
    expect(entries.map((entry) => entry.entry)).toEqual([true, false, false, true]);
  });

  it("omits the section when nothing is parked", async () => {
    const h = harness({
      "agent.list": () => agents,
      "agent.descendants": () => ({ descendants: [] }),
      "agent.parked": () => ({ items: [] }),
    });
    expect((await h.service.read("herdr:", 3000)).split("\n")).toHaveLength(1);
  });

  it.each([
    ["an App without the command", () => new Error("Unsupported Herdr bridge command")],
    ["a failing call", () => new Error("socket closed")],
    ["an invalid reply", () => ({ items: "nope" })],
  ])("omits the section quietly for %s", async (_label, reply) => {
    const h = harness({
      "agent.list": () => agents,
      "agent.descendants": () => ({ descendants: [] }),
      "agent.parked": reply,
    });
    const read = await h.service.read("herdr:", 3000);
    expect(read).toContain("laptop/t7");
    expect(read).not.toContain("Parked");
  });

  it("lists a parked helper even when no agent is running", async () => {
    const h = harness({
      "agent.list": () => ({ agents: [] }),
      "agent.parked": () => ({ items: [raw()] }),
    });
    expect(await h.service.read("herdr:", 3000)).toContain("pk-1a2b3c4d");
  });
});

describe("herdr:parked/<id>", () => {
  it("reads one bookmark by id or by name", async () => {
    const h = harness({
      "agent.parked": () => ({ items: [raw(), raw({ id: "pk-00000002", name: "qa" })] }),
    });
    for (const source of ["herdr:parked/pk-1a2b3c4d", "herdr:parked/pm"]) {
      const text = await h.service.read(source, 3000);
      expect(text).toContain("/sessions/sub.jsonl");
      expect(text).toContain("pk-1a2b3c4d");
      expect(text).not.toContain("pk-00000002");
    }
  });

  it("refuses a bookmark the caller does not have", async () => {
    const h = harness({ "agent.parked": () => ({ items: [raw()] }) });
    await expect(h.service.read("herdr:parked/pk-ffffffff", 3000)).rejects.toMatchObject({
      code: "HERDR_PARK_UNKNOWN",
      data: { id: "pk-ffffffff" },
    });
  });

  it("forgets a bookmark through a tracked command", async () => {
    const h = harness({
      "agent.parked.forget": (args) => ({ outcome: "forgotten", id: args.id, name: "pm" }),
    });
    const receipts: { id: string; revision: string }[] = [];
    const forgotten = await h.service.forgetParked("herdr:parked/pk-1a2b3c4d", receipts);
    expect(forgotten).toEqual({ id: "pk-1a2b3c4d", name: "pm" });
    expect(h.calls).toMatchObject([
      { name: "agent.parked.forget", args: { id: "pk-1a2b3c4d" }, tracked: true },
    ]);
    expect(receipts).toHaveLength(1);
  });

  it("resolves a name to its id before forgetting", async () => {
    const h = harness({
      "agent.parked": () => ({ items: [raw()] }),
      "agent.parked.forget": (args) => ({ outcome: "forgotten", id: args.id, name: "pm" }),
    });
    await h.service.forgetParked("herdr:parked/pm");
    expect(h.calls.find((call) => call.name === "agent.parked.forget")?.args).toEqual({
      id: "pk-1a2b3c4d",
    });
  });

  it.each([
    ["HERDR_PARK_UNKNOWN", { id: "pk-1a2b3c4d" }],
    ["HERDR_PARK_BUSY", { requestId: "restore-pk-1a2b3c4d" }],
  ])("reports the App's refusal %s with its data", async (code, data) => {
    const h = harness({
      "agent.parked.forget": () =>
        Object.assign(new Error("App reason"), {
          code: "HERDR_NOT_SUBMITTED",
          effect: "not-applied",
          reason: "refused",
          refusal: { code, data },
        }),
    });
    await expect(h.service.forgetParked("herdr:parked/pk-1a2b3c4d")).rejects.toMatchObject({
      code,
      effect: "not-applied",
      data,
    });
  });

  it("fails on an App without the command", async () => {
    const h = harness({
      "agent.parked.forget": () => new Error("Unsupported Herdr bridge command"),
    });
    await expect(h.service.forgetParked("herdr:parked/pk-1a2b3c4d")).rejects.toMatchObject({
      code: "HERDR_PARK_UNSUPPORTED",
    });
  });
});
