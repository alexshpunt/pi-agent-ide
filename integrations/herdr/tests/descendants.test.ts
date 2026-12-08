import { describe, expect, it } from "vitest";
import { cascadePlan, descendantsReply, type DescendantNode } from "#herdr/descendants.ts";
import { HerdrService, subtreeSummary } from "#herdr/service.ts";
import { stopHint } from "#herdr/stop-notice.ts";

const node = (
  terminal: string,
  parent: string,
  depth: number,
  extra: Record<string, unknown> = {},
) => ({
  terminal,
  name: `name-${terminal}`,
  parent,
  depth,
  relation: "replica",
  state: "live",
  status: "idle",
  exited: false,
  orphan: false,
  pid: Number(terminal.slice(3)) * 10,
  session: `s-${terminal}`,
  ...extra,
});
const target = (extra: Record<string, unknown> = {}) => ({
  terminal: "m/t1",
  name: "root",
  state: "live",
  status: "idle",
  exited: false,
  pid: 10,
  session: "s-m/t1",
  owner: { terminal: "m/t0", session: "owner" },
  orphan: false,
  ...extra,
});
/** t1 owns t2 (t3 below it), a tamed t4 (t5 below it) and a finished t6. */
const tree = () => [
  node("m/t3", "m/t2", 2, { relation: "subagent" }),
  node("m/t2", "m/t1", 1),
  node("m/t4", "m/t1", 1, { relation: "tamed" }),
  node("m/t5", "m/t4", 2),
  node("m/t6", "m/t1", 1, { state: "finished", pid: null, session: null }),
];

function harness(
  options: {
    target?: Record<string, unknown>;
    descendants?: Record<string, unknown>[] | (() => never);
    fail?: Record<string, string>;
    origin?: string;
    release?: () => unknown;
    readOwnership?: () => unknown;
    parked?: Record<string, unknown>[];
    inspect?: (args: Record<string, unknown>) => unknown;
  } = {},
) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide({
        version: 1,
        ...(options.origin && { origin: async () => ({ terminal: options.origin }) }),
        async command(name: string, args: Record<string, unknown>) {
          calls.push({ name, args });
          if (name === "agent.descendants") {
            if (typeof options.descendants === "function") return options.descendants();
            return args.terminal === undefined
              ? { descendants: options.descendants ?? tree() }
              : { target: target(options.target), descendants: options.descendants ?? tree() };
          }
          if (name === "agent.remove") {
            const failure = options.fail?.[String(args.terminal)];
            if (failure) throw new Error(failure);
            return { outcome: "removed" };
          }
          if (name === "agent.ownership") {
            if (args.action === "release" && options.release) return options.release();
            if (args.action === "read" && options.readOwnership) return options.readOwnership();
            return { owner: null, revision: 7 };
          }
          if (name === "agent.parked") {
            if (!options.parked) throw new Error("Unsupported Herdr bridge command");
            return { items: options.parked };
          }
          if (name === "agent.inspect" && options.inspect) return options.inspect(args);
          if (name === "agent.inspect")
            return {
              terminal: args.terminal,
              name: "fixture",
              state: "live",
              pid: 10,
              session: "s-m/t1",
              inspection: {
                busy: false,
                failed: false,
                omitted: { calls: 0, reasoning: 0 },
                events: [],
              },
            };
          if (name === "agent.list")
            return { agents: [{ terminal: "m/t2", name: "child", state: "live" }] };
          throw new Error(`unexpected ${name}`);
        },
      });
    },
  };
  return { service: new HerdrService({ events } as never, () => "owner"), calls };
}
const parsed = (value: unknown) => {
  const reply = descendantsReply(value);
  if (!reply) throw new Error("fixture is not a descendants reply");
  return reply;
};
const removed = (calls: { name: string; args: Record<string, unknown> }[]) =>
  calls.filter((call) => call.name === "agent.remove").map((call) => call.args.terminal);

describe("the descendants reply", () => {
  it("accepts the documented shape and rejects an unknown state", () => {
    expect(descendantsReply({ target: target(), descendants: tree() })?.descendants).toHaveLength(
      5,
    );
    expect(descendantsReply({ descendants: [node("m/t2", "m/t1", 1, { state: "dead" })] })).toBe(
      undefined,
    );
    expect(descendantsReply({ nothing: true })).toBe(undefined);
  });

  it("closes deepest first, releases a tamed helper and leaves what is below it alone", () => {
    const reply = parsed({ target: target(), descendants: tree() });
    const plan = cascadePlan(reply);
    expect(plan.close.map((item: DescendantNode) => item.terminal)).toEqual(["m/t3", "m/t2"]);
    expect(plan.release.map((item: DescendantNode) => item.terminal)).toEqual(["m/t4"]);
  });
});

describe("deleting an agent that owns live agents", () => {
  it("is refused with the list of everything it owns, closing nothing", async () => {
    const h = harness();
    await h.service.read("herdr:m/t1", 3000);
    const error = await h.service.remove("herdr:m/t1").catch((value: unknown) => value);
    expect(error).toMatchObject({ code: "HERDR_DELETE_HAS_CHILDREN", effect: "not-applied" });
    expect(
      (error as { descendants: DescendantNode[] }).descendants.map((item) => item.terminal),
    ).toEqual(["m/t2", "m/t4", "m/t3"]);
    expect(removed(h.calls)).toEqual([]);
  });

  it("goes ahead when everything below it has finished", async () => {
    const h = harness({ descendants: [node("m/t6", "m/t1", 1, { state: "finished" })] });
    await h.service.read("herdr:m/t1", 3000);
    await h.service.remove("herdr:m/t1");
    expect(removed(h.calls)).toEqual(["m/t1"]);
  });

  it("keeps the earlier behaviour on an App that cannot list descendants", async () => {
    const h = harness({
      descendants: () => {
        throw new Error("Unsupported Herdr bridge command");
      },
    });
    await h.service.read("herdr:m/t1", 3000);
    await h.service.remove("herdr:m/t1");
    expect(removed(h.calls)).toEqual(["m/t1"]);
  });

  it("closes nothing when the list cannot be read", async () => {
    const h = harness({
      descendants: () => {
        throw new Error("App did not answer");
      },
    });
    await h.service.read("herdr:m/t1", 3000);
    await expect(h.service.remove("herdr:m/t1")).rejects.toMatchObject({
      code: "HERDR_DELETE_FAILED",
      effect: "not-applied",
    });
    expect(removed(h.calls)).toEqual([]);
  });
});

describe("closing a subtree", () => {
  it("reports how many parked bookmarks a close kept, and nothing on an App without parking", async () => {
    const bookmark = (id: string) => ({
      id,
      name: id,
      state: "parked",
      relation: "subagent",
      parkedAt: 1,
      task: "task",
      child: { session: "s", sessionFile: "/s.jsonl", folder: "/repo", model: "p/m" },
    });
    const kept = harness({ parked: [bookmark("pk-1"), bookmark("pk-2")] });
    const result = await kept.service.removeSubtree("herdr:m/t1/subtree");
    expect(result.parkedKept).toBe(2);
    expect(subtreeSummary(result)).toContain("2 parked bookmarks kept");
    const old = await harness().service.removeSubtree("herdr:m/t1/subtree");
    expect(old.parkedKept).toBeUndefined();
    expect(subtreeSummary(old)).not.toContain("parked");
  });

  it("closes deepest first with identities from the list, then releases the tamed helper", async () => {
    const h = harness();
    const result = await h.service.removeSubtree("herdr:m/t1/subtree");
    expect(h.calls.filter((call) => call.name === "agent.remove").map((call) => call.args)).toEqual(
      [
        { terminal: "m/t3", pid: 30, session: "s-m/t3" },
        { terminal: "m/t2", pid: 20, session: "s-m/t2" },
        { terminal: "m/t1", pid: 10, session: "s-m/t1" },
      ],
    );
    // A hung target must not be asked anything: identities come from the list.
    expect(h.calls.some((call) => call.name === "agent.inspect")).toBe(false);
    expect(
      h.calls.find((call) => call.name === "agent.ownership" && call.args.action === "release")
        ?.args,
    ).toEqual({
      action: "release",
      terminal: "m/t4",
      expected: { pid: 40, session: "s-m/t4" },
      revision: 7,
    });
    expect(result.complete).toBe(true);
    expect(result.steps.map((step) => `${step.action} ${step.terminal}`)).toEqual([
      "closed m/t3",
      "closed m/t2",
      "closed m/t1",
      "released m/t4",
    ]);
    // The tamed helper and what is below it stay open.
    expect(removed(h.calls)).not.toContain("m/t4");
    expect(removed(h.calls)).not.toContain("m/t5");
  });

  it("closes nothing above an agent that could not be closed", async () => {
    const h = harness({ fail: { "m/t3": "The terminal is still live; its tab was retained." } });
    const result = await h.service.removeSubtree("herdr:m/t1/subtree");
    expect(removed(h.calls)).toEqual(["m/t3"]);
    expect(result.complete).toBe(false);
    expect(result.steps.map((step) => `${step.action} ${step.terminal}`)).toEqual([
      "failed m/t3",
      "skipped m/t2",
      "skipped m/t1",
      "skipped m/t4",
    ]);
    expect(h.calls.some((call) => call.args.action === "release")).toBe(false);
  });

  it("works for a target whose Pi is gone", async () => {
    const h = harness({ target: { state: "finished", exited: true } });
    const result = await h.service.removeSubtree("herdr:m/t1/subtree");
    expect(result.complete).toBe(true);
    expect(removed(h.calls)).toEqual(["m/t3", "m/t2", "m/t1"]);
  });

  it("closes what a vanished terminal owned without a read of it", async () => {
    const h = harness({
      target: { state: "finished", exited: true, pid: null, session: null, owner: null },
      descendants: tree().filter((item) => item.terminal !== "m/t4" && item.terminal !== "m/t5"),
    });
    const result = await h.service.removeSubtree("herdr:m/t1/subtree");
    expect(removed(h.calls)).toEqual(["m/t3", "m/t2"]);
    expect(result.steps.at(-1)).toMatchObject({ terminal: "m/t1", action: "already-gone" });
    expect(result.complete).toBe(true);
  });

  it("closes nothing when the ownership of a tamed helper cannot be read", async () => {
    const h = harness({
      readOwnership: () => {
        throw new Error("The target Pi changed; inspect it again before changing ownership");
      },
    });
    await expect(h.service.removeSubtree("herdr:m/t1/subtree")).rejects.toMatchObject({
      code: "HERDR_DELETE_FAILED",
      effect: "not-applied",
    });
    expect(removed(h.calls)).toEqual([]);
  });

  it("says a helper it could not release is still running as an orphan", async () => {
    const h = harness({
      release: () => {
        throw new Error("The ownership change may have applied; inspect it before retrying");
      },
    });
    const result = await h.service.removeSubtree("herdr:m/t1/subtree");
    expect(result.complete).toBe(false);
    const step = result.steps.find((item) => item.terminal === "m/t4");
    expect(step?.action).toBe("failed");
    expect(step?.reason).toContain("orphan of m/t1");
    expect(removed(h.calls)).toEqual(["m/t3", "m/t2", "m/t1"]);
  });

  it("needs no read of a target whose Pi exited and left a shell", async () => {
    const h = harness({ target: { owner: null, exited: true, state: "live", status: null } });
    const result = await h.service.removeSubtree("herdr:m/t1/subtree");
    expect(result.complete).toBe(true);
    expect(removed(h.calls)).toEqual(["m/t3", "m/t2", "m/t1"]);
    expect(h.calls.some((call) => call.name === "agent.inspect")).toBe(false);
  });

  it("neither reads nor releases a tamed helper whose Pi exited", async () => {
    const h = harness({
      descendants: tree().map((item) =>
        item.terminal === "m/t4" ? { ...item, exited: true, status: null } : item,
      ),
    });
    const result = await h.service.removeSubtree("herdr:m/t1/subtree");
    expect(result.complete).toBe(true);
    expect(result.steps.find((step) => step.terminal === "m/t4")?.action).toBe("already-gone");
    expect(h.calls.some((call) => call.name === "agent.ownership")).toBe(false);
    expect(removed(h.calls)).not.toContain("m/t4");
  });

  it("counts a live terminal whose Pi left it to a shell as exited", async () => {
    const live = (exited: boolean) =>
      harness({
        inspect: (args) => ({
          terminal: args.terminal,
          state: "live",
          exited,
          pid: 10,
          session: "s",
        }),
      }).service.retainedExit("m/t1");
    expect(await live(true)).toMatchObject({ exited: true });
    expect(await live(false)).toBeUndefined();
  });

  it("is for the owner of the target only", async () => {
    const h = harness({ target: { owner: { terminal: "m/t0", session: "someone-else" } } });
    await expect(h.service.removeSubtree("herdr:m/t1/subtree")).rejects.toMatchObject({
      code: "HERDR_DELETE_NOT_OWNER",
      effect: "not-applied",
    });
    expect(removed(h.calls)).toEqual([]);
  });

  it("is open to anyone for an orphan, whose owner is gone", async () => {
    const h = harness({
      target: { owner: { terminal: "m/t0", session: "someone-else" }, orphan: true },
    });
    expect((await h.service.removeSubtree("herdr:m/t1/subtree")).complete).toBe(true);
  });

  it("needs a read of an agent nobody owns, which is the user's", async () => {
    const h = harness({ target: { owner: null } });
    await expect(h.service.removeSubtree("herdr:m/t1/subtree")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
    });
    await h.service.read("herdr:m/t1", 3000);
    expect((await h.service.removeSubtree("herdr:m/t1/subtree")).complete).toBe(true);
  });

  it("refuses a subtree that holds the caller's own terminal before closing anything", async () => {
    const h = harness({ origin: "m/t2" });
    await expect(h.service.removeSubtree("herdr:m/t1/subtree")).rejects.toMatchObject({
      code: "HERDR_DELETE_SELF",
      effect: "not-applied",
    });
    expect(removed(h.calls)).toEqual([]);
  });

  it("needs an App that lists descendants", async () => {
    const h = harness({
      descendants: () => {
        throw new Error("Unsupported Herdr bridge command");
      },
    });
    await expect(h.service.removeSubtree("herdr:m/t1/subtree")).rejects.toMatchObject({
      code: "HERDR_DELETE_UNSUPPORTED",
    });
  });

  it("treats an agent that is already gone as closed", async () => {
    const h = harness({ fail: { "m/t3": "Cannot inspect m/t3: terminal not found" } });
    const result = await h.service.removeSubtree("herdr:m/t1/subtree");
    expect(result.complete).toBe(true);
    expect(result.steps[0]).toMatchObject({ terminal: "m/t3", action: "already-gone" });
  });

  it("is a different address from a single agent", async () => {
    await expect(harness().service.remove("herdr:m/t1/subtree")).rejects.toMatchObject({
      code: "HERDR_INVALID_ADDRESS",
    });
    await expect(harness().service.send("herdr:m/t1/subtree", "hi")).rejects.toMatchObject({
      code: "HERDR_INVALID_ADDRESS",
    });
  });
});

describe("reading what an agent owns", () => {
  it("lists the subtree", async () => {
    const text = await harness().service.read("herdr:m/t1/subtree", 3000);
    for (const terminal of ["m/t2", "m/t3", "m/t4", "m/t5", "m/t6"])
      expect(text).toContain(terminal);
    expect(text).toContain("depth 2");
  });

  it("marks listed agents whose owner is gone", async () => {
    const h = harness({ descendants: [node("m/t2", "m/t1", 1, { orphan: true })] });
    const lines = (await h.service.read("herdr:", 3000)).split("\n");
    expect(lines).toHaveLength(1);
    // The line names the owner that is gone; an unmarked agent's line does not.
    expect(lines[0]).toContain("m/t2");
    expect(lines[0]).toContain("m/t1");
    const plain = harness({ descendants: [node("m/t2", "m/t1", 1)] });
    expect(await plain.service.read("herdr:", 3000)).not.toContain("m/t1");
  });

  it("still lists agents when the descendants lookup fails", async () => {
    const h = harness({
      descendants: () => {
        throw new Error("Unsupported Herdr bridge command");
      },
    });
    expect(await h.service.read("herdr:", 3000)).toContain("m/t2");
  });
});

describe("a stop notice for a helper that left agents running", () => {
  const frame = {
    kind: "replica" as const,
    source: "herdr:m/t1",
    status: "exited" as const,
    value: undefined,
    final: true,
    wake: true,
  };
  it("names them and the way to close them", () => {
    const orphans = parsed({ descendants: tree() }).descendants.slice(0, 2);
    const hint = stopHint({ ...frame, orphans });
    expect(hint).toContain("m/t3");
    expect(hint).toContain("m/t2");
    expect(hint).toContain("herdr:m/t1/subtree");
  });
  it("is unchanged without any", () => {
    expect(stopHint({ ...frame, orphans: [] })).toBe(stopHint(frame));
  });
});
