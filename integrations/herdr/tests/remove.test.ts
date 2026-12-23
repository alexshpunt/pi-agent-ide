import { describe, expect, it } from "vitest";
import { HerdrService, subtreeEffect, subtreeSummary } from "#herdr/service.ts";
import { trackedBridge } from "./fixtures/exited-helper.ts";

type Reply = () => unknown;

/** A bridge that tracks requests like the App's, with one agent whose agent.remove reply the test chooses. */
function harness(remove: (terminal: string) => unknown, children: string[] = []) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const bridge = trackedBridge(async (name, args) => {
    calls.push({ name, args });
    if (name === "agent.inspect")
      return {
        terminal: args.terminal,
        name: "fixture",
        state: "live",
        pid: 1,
        session: "s1",
        inspection: {
          busy: false,
          failed: false,
          omitted: { calls: 0, reasoning: 0 },
          events: [{ kind: "reply", at: "2026-11-17T00:00:00Z", text: "reply-fixture" }],
        },
      };
    if (name === "agent.descendants")
      return {
        target: { terminal: args.terminal, state: "live", pid: 1, session: "s1", owner: null },
        descendants: children.map((terminal) => ({
          terminal,
          name: null,
          parent: args.terminal,
          relation: "subagent",
          state: "live",
          status: "idle",
          depth: 1,
          pid: 2,
          session: "s2",
          orphan: false,
          exited: false,
        })),
      };
    if (name === "agent.remove") return remove(String(args.terminal));
    if (name === "agent.send") return { outcome: "submitted" };
    throw new Error(`unexpected ${name}`);
  });
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide(bridge);
    },
  };
  return { service: new HerdrService({ events } as never, () => "owner"), calls, bridge };
}
const fail =
  (message: string): Reply =>
  () => {
    throw new Error(message);
  };

/** What the App answers before it ends anything, with the code each refusal reads as. */
const refusals = [
  [
    "The agent PID or session changed. Inspect it and use the current identity.",
    "HERDR_STALE_TARGET",
  ],
  ["No current Pi identity in this terminal. Inspect it before acting.", "HERDR_STALE_TARGET"],
  ["The agent is no longer asleep; inspect it again", "HERDR_STALE_TARGET"],
  ["Do not manage the calling Pi through its own Herdr agent tool.", "HERDR_DELETE_SELF"],
  [
    "Remove only an agent in its own single-pane tab; split tabs and unrelated panes are preserved.",
    "HERDR_DELETE_SPLIT_TAB",
  ],
  ["Cannot inspect m/t7: terminal not found", "HERDR_UNKNOWN_AGENT"],
  [
    "The selector resolved through a display name. Use the stable terminal id from agent.list.",
    "HERDR_UNKNOWN_AGENT",
  ],
  ["Cannot inspect m/t7: connection closed", "HERDR_DELETE_REFUSED"],
  [
    "The caller placement or core connection changed. Inspect Herdr before retrying.",
    "HERDR_DELETE_REFUSED",
  ],
  [
    "The App could not validate the request's caller or command. Inspect the initiating terminal before retrying.",
    "HERDR_DELETE_REFUSED",
  ],
  // The App appends its own warning to any error of an outdated extension.
  [
    "Do not manage the calling Pi through its own Herdr agent tool. The orchestration extension is outdated. Run reload_pi.",
    "HERDR_DELETE_SELF",
  ],
] as const;

/** Answers that follow the start of the closure, can come after it, or that nothing places. */
const uncertain = [
  "The terminal is still live; its tab was retained.",
  "agent.remove: timed out",
  "agent.remove: stale terminal record",
  "The agent ended, but its tab changed during removal. The tab was retained.",
  "This machine's layout is unavailable. Try again when it reconnects.",
  "App accepted the request, but completion is unknown. Inspect Herdr before repeating a mutation.",
  "The App restarted or its route changed; this request effect is unknown. Inspect it before retrying.",
];

describe("closing a Herdr agent", () => {
  it("requires a read in this session", async () => {
    const h = harness(() => ({ outcome: "removed" }));
    await expect(h.service.remove("herdr:m/t7")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
      effect: "not-applied",
    });
    expect(h.calls.some((call) => call.name === "agent.remove")).toBe(false);
  });

  it("removes the identity it read and forgets it afterwards", async () => {
    const h = harness(() => ({ outcome: "removed" }));
    await h.service.read("herdr:m/t7", 3000);
    await h.service.remove("herdr:m/t7");
    expect(h.calls.find((call) => call.name === "agent.remove")?.args).toEqual({
      terminal: "m/t7",
      pid: 1,
      session: "s1",
    });
    // A replacement Pi in the same terminal needs its own read before a message or another delete.
    await expect(h.service.send("herdr:m/t7", "hello")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
    });
    await expect(h.service.remove("herdr:m/t7")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
    });
  });

  it.each(refusals)('reports the refusal "%s" as %s', async (message, code) => {
    const h = harness(fail(message));
    await h.service.read("herdr:m/t7", 3000);
    await expect(h.service.remove("herdr:m/t7")).rejects.toMatchObject({
      code,
      effect: "not-applied",
    });
    // Nothing happened, so the App has no interrupted closure left to report.
    expect(h.bridge.unsettled()).toEqual([]);
    // A refused delete keeps the read, so the agent can be messaged again.
    await expect(h.service.send("herdr:m/t7", "hello")).resolves.toBeUndefined();
  });

  it.each(uncertain)('keeps the outcome of "%s" unknown', async (message) => {
    const h = harness(fail(message));
    await h.service.read("herdr:m/t7", 3000);
    await expect(h.service.remove("herdr:m/t7")).rejects.toMatchObject({
      code: "HERDR_OUTCOME_UNKNOWN",
      effect: "unknown",
    });
    expect(h.bridge.unsettled()).toEqual(["agent.remove"]);
  });

  it("still reports the refusal when the App's record cannot be settled", async () => {
    const h = harness(fail("Do not manage the calling Pi through its own Herdr agent tool."));
    h.bridge.recovery.list = async () => {
      throw new Error("fixture");
    };
    await h.service.read("herdr:m/t7", 3000);
    await expect(h.service.remove("herdr:m/t7")).rejects.toMatchObject({
      code: "HERDR_DELETE_SELF",
    });
  });

  it("refuses a command the bridge does not know before anything is sent", async () => {
    const h = harness(fail("Unsupported Herdr bridge command"));
    await h.service.read("herdr:m/t7", 3000);
    await expect(h.service.remove("herdr:m/t7")).rejects.toMatchObject({
      code: "HERDR_DELETE_UNSUPPORTED",
      effect: "not-applied",
    });
  });

  it.each([
    ["HERDR_NOT_SUBMITTED", "not-applied"],
    ["HERDR_OUTCOME_UNKNOWN", "unknown"],
  ])("preserves the bridge's structured %s outcome", async (code, effect) => {
    const h = harness(() => {
      throw Object.assign(new Error("fixture"), { code, effect, requestId: "request-fixture" });
    });
    await h.service.read("herdr:m/t7", 3000);
    await expect(h.service.remove("herdr:m/t7")).rejects.toMatchObject({ code, effect });
  });

  it("does not treat a malformed bridge refusal as proof that the operation was not applied", async () => {
    const h = harness(() => {
      throw Object.assign(new Error("fixture"), {
        code: "HERDR_NOT_SUBMITTED",
        effect: "unknown",
      });
    });
    await h.service.read("herdr:m/t7", 3000);
    await expect(h.service.remove("herdr:m/t7")).rejects.toMatchObject({
      code: "HERDR_DELETE_FAILED",
      effect: "unknown",
    });
  });

  it("rejects history addresses", async () => {
    await expect(harness(() => ({})).service.remove("herdr:m/t7/history")).rejects.toMatchObject({
      code: "UNSUPPORTED_OPERATION",
    });
  });
});

describe("closing a Herdr subtree", () => {
  const subtree = async (refuse: Record<string, string>) => {
    const h = harness(
      (terminal) => {
        if (refuse[terminal]) throw new Error(refuse[terminal]);
        return { outcome: "removed" };
      },
      ["m/t8"],
    );
    await h.service.read("herdr:m/t7", 3000);
    const result = await h.service.removeSubtree("herdr:m/t7/subtree");
    return { result, unsettled: h.bridge.unsettled() };
  };

  it.each(refusals.filter(([message]) => !message.startsWith("Cannot inspect m/t7")))(
    'reports the refusal "%s" of a descendant as %s',
    async (message, code) => {
      // HERDR_UNKNOWN_AGENT says nothing is there, which for a cascade is the wanted state.
      const { result, unsettled } = await subtree({ "m/t8": message });
      const gone = code === "HERDR_UNKNOWN_AGENT";
      expect(result.steps[0]).toMatchObject(
        gone
          ? { terminal: "m/t8", action: "already-gone" }
          : { terminal: "m/t8", action: "failed", code, effect: "not-applied" },
      );
      expect(result.complete).toBe(gone);
      // The summary names the refusal once.
      expect(subtreeSummary(result).split(code)).toHaveLength(gone ? 1 : 2);
      expect(subtreeEffect(result)).toBe(gone ? "applied" : "not-applied");
      expect(unsettled).toEqual([]);
    },
  );

  it("counts a descendant the App no longer finds as gone", async () => {
    const { result, unsettled } = await subtree({
      "m/t8": "Cannot inspect m/t8: terminal not found",
    });
    expect(result.steps[0]).toMatchObject({ terminal: "m/t8", action: "already-gone" });
    expect(result.complete).toBe(true);
    expect(unsettled).toEqual([]);
  });

  it.each(uncertain)('keeps the outcome of "%s" for a descendant unknown', async (message) => {
    const { result, unsettled } = await subtree({ "m/t8": message });
    expect(result.steps[0]).toMatchObject({
      terminal: "m/t8",
      action: "failed",
      code: "HERDR_OUTCOME_UNKNOWN",
      effect: "unknown",
    });
    expect(result.steps[1]).toMatchObject({ terminal: "m/t7", action: "skipped" });
    expect(subtreeEffect(result)).toBe("unknown");
    expect(unsettled).toEqual(["agent.remove"]);
  });
});
