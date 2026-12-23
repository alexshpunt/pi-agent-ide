import { describe, expect, it } from "vitest";
import { registerPark } from "#herdr/park.ts";
import { REPLICA_CLOSED, ReplicaWatcher, type ReplicaMessageDetails } from "#herdr/replicate.ts";
import { HerdrService } from "#herdr/service.ts";
import { registerSubagent } from "#herdr/subagent.ts";
import { AgentWaiter } from "#herdr/wait.ts";

type Args = Record<string, unknown>;
type Reply = Record<string, unknown> | Error;
type Replies = Partial<Record<string, (args: Args) => Reply>>;
type ToolResult = { content: { text: string }[]; details: Record<string, unknown> };

const BOOKMARK = "pk-1a2b3c4d";
const parkedReply = {
  outcome: "parked",
  bookmark: BOOKMARK,
  name: "pm",
  terminal: "laptop/t5",
  session: "sub",
  sessionFile: "/sessions/sub.jsonl",
  relation: "subagent",
};
const item = (extra: Args = {}) => ({
  id: BOOKMARK,
  name: "pm",
  state: "parked",
  relation: "subagent",
  parkedAt: Date.now() - 3 * 3_600_000,
  task: "You are a sub-agent started with subagent.\n\nYour assignment:\nKeep the backlog in order.",
  child: { session: "sub", sessionFile: "/sessions/sub.jsonl", folder: "/repo", model: "p/b" },
  ...extra,
});
/** What the App's client throws for a definite refusal. */
const refusal = (code: string, data: Args = {}) =>
  Object.assign(new Error("App reason"), {
    code: "HERDR_NOT_SUBMITTED",
    effect: "not-applied",
    reason: "refused",
    refusal: { code, data },
  });
const timeline = (terminal: string, reply: string, at: string, session = "sub") => ({
  terminal,
  name: "pm",
  state: "live",
  pid: 7,
  session,
  inspection: {
    busy: false,
    failed: false,
    omitted: { calls: 0, reasoning: 0 },
    events: [{ kind: "reply", at, text: reply }],
  },
});
const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};
const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Herdr bridge with one idle sub-agent that park closes and restore starts again as laptop/t9. */
function harness(extra: Replies = {}, reminderMs = 150) {
  const calls: { name: string; args: Args; toolCallId?: string | null }[] = [];
  const world = { parentAlive: true, childAlive: true, restored: false };
  const replies: Replies = {
    "agent.subagent": () => ({ outcome: "started", terminal: "laptop/t5", model: "p/b" }),
    "agent.list": () => ({
      agents: [
        ...(world.childAlive
          ? [{ terminal: "laptop/t5", name: "pm", state: "live", status: "idle" }]
          : []),
        ...(world.restored
          ? [{ terminal: "laptop/t9", name: "pm", state: "live", status: "idle" }]
          : []),
      ],
    }),
    "agent.inspect": (args) => {
      if (args.terminal === "laptop/t9")
        return timeline("laptop/t9", "restored-reply", "2026-11-19T00:00:00Z");
      if (!world.childAlive) throw new Error("Cannot inspect laptop/t5: terminal not found");
      return timeline("laptop/t5", "first-reply", "2026-11-19T00:00:00Z");
    },
    "agent.park": () => {
      world.childAlive = false;
      return parkedReply;
    },
    "agent.parked": () => ({ items: [] }),
    "agent.restore": () => {
      world.restored = true;
      return {
        outcome: "restored",
        terminal: "laptop/t9",
        space: "laptop/sp2",
        tab: "laptop/tb2",
        name: "pm",
        bookmark: BOOKMARK,
        session: "sub",
        sessionFile: "/sessions/sub.jsonl",
        relation: "subagent",
        confirmed: true,
      };
    },
    ...extra,
  };
  const answer = (name: string, args: Args): unknown => {
    if (name === "agent.helper-locate") return null;
    if (name === "agent.descendants")
      return { target: { terminal: args.terminal, state: "live", owner: null }, descendants: [] };
    const reply =
      replies[name]?.(args) ??
      (name === "agent.ownership"
        ? { owner: { terminal: "workstation/t1", session: "owner" }, revision: 3 }
        : undefined);
    if (!reply) throw new Error(`unexpected ${name}`);
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const events = {
    on() {
      return () => {};
    },
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide({
        version: 1,
        async command(name: string, args: Args) {
          calls.push({ name, args });
          return answer(name, args);
        },
        async commandTracked(name: string, args: Args, options: { toolCallId: string | null }) {
          calls.push({ name, args, toolCallId: options.toolCallId });
          return { id: `receipt-${calls.length}`, revision: "1", result: answer(name, args) };
        },
      });
    },
  };
  const service = new HerdrService({ events }, () => "owner");
  const waiter = new AgentWaiter(service, async () => 3000, {
    pollMs: 1,
    sendGraceMs: 5000,
    maxFailures: 50,
  });
  const sent: { content: string; details: ReplicaMessageDetails }[] = [];
  const entries: { customType: string; data: Record<string, unknown> }[] = [];
  type Tool = {
    name: string;
    execute(
      id: string,
      params: Args,
      a: undefined,
      b: undefined,
      ctx: unknown,
    ): Promise<ToolResult>;
  };
  const tools = new Map<string, Tool>();
  const pi = {
    events,
    sendMessage(message: { content: string; details: ReplicaMessageDetails }) {
      sent.push(message);
    },
    appendEntry(customType: string, data: Record<string, unknown>) {
      entries.push({ customType, data });
    },
    registerTool(definition: Tool) {
      tools.set(definition.name, definition);
    },
  };
  const watcher = new ReplicaWatcher(
    pi as never,
    waiter,
    () => "owner",
    { startupMs: 2000, restoreMs: 200 },
    async () => reminderMs,
  );
  registerSubagent(pi as never, watcher, () => "owner");
  registerPark(pi as never, watcher, () => "owner");
  const ctx = {
    cwd: "/repo",
    ui: { setStatus() {} },
    sessionManager: { getSessionId: () => "session-1" },
  };
  const run = (tool: string, params: Args, id = "call-1") => {
    const found = tools.get(tool);
    if (!found) throw new Error(`${tool} was not registered`);
    return found.execute(id, params, undefined, undefined, ctx);
  };
  /** Start the sub-agent and wait until its follow verified its owner, as a parent that has run a while. */
  const launched = async () => {
    await run("subagent", { name: "pm", task: "Keep the backlog in order.", profile: "feature" });
    await until(() => service.watchedKey("laptop/t5") !== undefined);
  };
  const closed = () => entries.filter((entry) => entry.customType === REPLICA_CLOSED);
  return { service, watcher, sent, entries, calls, run, launched, closed, world };
}

describe("park", () => {
  it("closes the idle helper through a tracked command with its follow identity and ends the follow", async () => {
    const h = harness();
    await h.launched();
    const result = await h.run("park", { terminal: "herdr:laptop/t5" }, "park-1");
    const park = h.calls.find((call) => call.name === "agent.park");
    expect(park).toMatchObject({
      args: { terminal: "laptop/t5", pid: 7, session: "sub", revision: 3 },
      toolCallId: "park-1",
    });
    expect(result.details).toMatchObject({
      kind: "herdr-park",
      bookmark: BOOKMARK,
      name: "pm",
      owner: "owner",
      terminal: "laptop/t5",
    });
    expect(result.details.herdrReceipts).toHaveLength(1);
    expect(h.watcher.count).toBe(0);
    expect(h.closed()).toHaveLength(1);
    expect(h.closed()[0].data).toMatchObject({
      terminal: "laptop/t5",
      owner: "owner",
      parked: { bookmark: BOOKMARK, name: "pm" },
    });
    // No stop notice and no idle reminder follow a park.
    await quiet(450);
    expect(h.sent).toHaveLength(0);
  });

  it("would have reminded the owner of the idle helper had it stayed open", async () => {
    const h = harness();
    await h.launched();
    await until(() => h.sent.length === 1);
    expect(h.sent[0].details).toMatchObject({ reminded: true, final: false });
    h.watcher.stopAll();
  });

  it("answers a read of the parked helper's old address with the bookmark it became", async () => {
    const h = harness();
    await h.launched();
    await h.run("park", { terminal: "laptop/t5" });
    await expect(h.service.read("herdr:laptop/t5", 3000)).rejects.toMatchObject({
      code: "HERDR_PARKED",
      data: { bookmark: BOOKMARK, name: "pm" },
    });
    await expect(h.service.send("herdr:laptop/t5", "hello")).rejects.toMatchObject({
      code: "HERDR_PARKED",
    });
    // A repeated park changes nothing and asks the App nothing.
    const again = await h.run("park", { terminal: "laptop/t5" }, "park-2");
    expect(again.details).toMatchObject({ bookmark: BOOKMARK, repeated: true });
    expect(h.calls.filter((call) => call.name === "agent.park")).toHaveLength(1);
  });

  it("repeats a park whose outcome is unknown with the follow's identity after the terminal is gone", async () => {
    let attempts = 0;
    const h = harness({
      "agent.park": () => {
        attempts++;
        if (attempts === 1) {
          h.world.childAlive = false;
          return Object.assign(new Error("lost"), {
            code: "HERDR_OUTCOME_UNKNOWN",
            effect: "unknown",
          });
        }
        return { ...parkedReply, repeated: true };
      },
    });
    await h.launched();
    await expect(h.run("park", { terminal: "laptop/t5" }, "park-1")).rejects.toMatchObject({
      code: "HERDR_OUTCOME_UNKNOWN",
      effect: "unknown",
    });
    expect(h.watcher.count).toBe(1);
    const result = await h.run("park", { terminal: "laptop/t5" }, "park-2");
    const parks = h.calls.filter((call) => call.name === "agent.park");
    expect(parks).toHaveLength(2);
    expect(parks[1].args).toEqual(parks[0].args);
    expect(result.details).toMatchObject({ bookmark: BOOKMARK, repeated: true });
    expect(h.watcher.count).toBe(0);
  });

  const refusals: [string, Args][] = [
    ["HERDR_PARK_NOT_OWNER", { owner: { terminal: "laptop/t1", session: "another" } }],
    ["HERDR_PARK_NOT_OWNER", { owner: null }],
    ["HERDR_PARK_NOT_HELPER", { relation: "tamed" }],
    ["HERDR_PARK_NOT_HELPER", { relation: null }],
    ["HERDR_PARK_STALE", {}],
    ["HERDR_PARK_SPLIT_TAB", {}],
    [
      "HERDR_PARK_DESCENDANTS",
      {
        nodes: [
          {
            terminal: "laptop/t6",
            name: "worker",
            state: "live",
            status: "working",
            depth: 1,
            relation: "subagent",
          },
          {
            terminal: "laptop/t7",
            name: "gone",
            state: "live",
            status: null,
            depth: 2,
            relation: "replica",
          },
        ],
      },
    ],
    ["HERDR_PARK_WORKING", { reason: "turn", items: [] }],
    ["HERDR_PARK_WORKING", { reason: "hold", items: [] }],
    [
      "HERDR_PARK_WORKING",
      { reason: "busy", items: [{ kind: "shell", summary: "npm test", ageMs: 42_000 }] },
    ],
    [
      "HERDR_PARK_WORKING",
      { reason: "pending", items: [{ kind: "task", summary: "LPT-1 In Progress" }] },
    ],
    ["HERDR_PARK_WORKING", { reason: "question", items: [{ kind: "question", summary: "Ok?" }] }],
    ["HERDR_PARK_WORKING", { reason: "unreadable", items: [] }],
    ["HERDR_PARK_NOT_REOPENABLE", { reason: "no session file" }],
    ["HERDR_PARK_FULL", { limit: 32, items: [{ id: "pk-00000001", name: "old" }] }],
    ["HERDR_PARK_CONFLICT", {}],
  ];
  it.each(refusals)(
    "reports the App's refusal %s with its data and leaves the helper followed",
    async (code, data) => {
      const h = harness({ "agent.park": () => refusal(code, data) });
      await h.launched();
      await expect(h.run("park", { terminal: "laptop/t5" })).rejects.toMatchObject({
        code,
        effect: "not-applied",
        data,
      });
      expect(h.watcher.count).toBe(1);
      expect(h.closed()).toHaveLength(0);
      h.watcher.stopAll();
    },
  );

  it("treats any other failure as an unknown effect and keeps following", async () => {
    const h = harness({ "agent.park": () => new Error("The terminal is still live.") });
    await h.launched();
    await expect(h.run("park", { terminal: "laptop/t5" })).rejects.toMatchObject({
      code: "HERDR_PARK_FAILED",
      effect: "unknown",
    });
    expect(h.watcher.count).toBe(1);
    h.watcher.stopAll();
  });

  it("fails on an App without the command, with no effect", async () => {
    const h = harness({ "agent.park": () => new Error("Unsupported Herdr bridge command") });
    await h.launched();
    await expect(h.run("park", { terminal: "laptop/t5" })).rejects.toMatchObject({
      code: "HERDR_PARK_UNSUPPORTED",
      effect: "not-applied",
    });
    expect(h.watcher.count).toBe(1);
    expect(h.closed()).toHaveLength(0);
    h.watcher.stopAll();
  });

  it("checks the owner itself for an agent that is not followed", async () => {
    const h = harness({
      "agent.ownership": () => ({
        owner: { terminal: "laptop/t1", session: "another" },
        revision: 1,
      }),
    });
    await h.service.read("herdr:laptop/t5", 3000);
    await expect(h.run("park", { terminal: "laptop/t5" })).rejects.toMatchObject({
      code: "HERDR_PARK_NOT_OWNER",
      data: { owner: { session: "another" } },
    });
    expect(h.calls.some((call) => call.name === "agent.park")).toBe(false);
  });
});

describe("an App answer given before it dispatched the request", () => {
  const answered = (message: string) => () =>
    Object.assign(new Error(message), {
      code: "HERDR_OUTCOME_UNKNOWN",
      effect: "unknown",
      requestId: "request-fixture",
    });
  const placement =
    "The caller placement or core connection changed. Inspect Herdr before retrying.";

  it.each([
    placement,
    "Do not manage the calling Pi through its own Herdr agent tool.",
    "The App could not validate the request's caller or command. Inspect the initiating terminal before retrying. The orchestration extension is outdated. Run reload_pi.",
  ])('refuses the park for "%s" and keeps following', async (message) => {
    const h = harness({ "agent.park": answered(message) });
    await h.launched();
    await expect(h.run("park", { terminal: "laptop/t5" })).rejects.toMatchObject({
      code: "HERDR_PARK_REFUSED",
      effect: "not-applied",
    });
    expect(h.watcher.count).toBe(1);
    h.watcher.stopAll();
  });

  it("refuses the restore and follows nothing", async () => {
    const h = harness({
      "agent.parked": () => ({ items: [item({})] }),
      "agent.restore": answered(placement),
    });
    await expect(h.run("restore", { bookmark: BOOKMARK })).rejects.toMatchObject({
      code: "HERDR_PARK_REFUSED",
      effect: "not-applied",
    });
    expect(h.watcher.count).toBe(0);
  });

  it("refuses to forget a bookmark", async () => {
    const h = harness({ "agent.parked.forget": answered(placement) });
    await expect(h.service.forgetParked(`herdr:parked/${BOOKMARK}`)).rejects.toMatchObject({
      code: "HERDR_PARK_REFUSED",
      effect: "not-applied",
    });
  });
});

describe("restore", () => {
  const listed = (extra: Args = {}) => ({ "agent.parked": () => ({ items: [item(extra)] }) });

  it("restores by name through a tracked command with a stable key, and follows the new terminal", async () => {
    const h = harness(listed());
    const result = await h.run(
      "restore",
      { bookmark: "pm", message: "Next request." },
      "restore-1",
    );
    const call = h.calls.find((entry) => entry.name === "agent.restore");
    // The App tags the message with the sender; the tool adds nothing.
    expect(call?.args).toEqual({
      id: BOOKMARK,
      requestId: `restore-${BOOKMARK}`,
      message: "Next request.",
    });
    expect(call?.toolCallId).toBe("restore-1");
    expect(result.details).toMatchObject({
      terminal: "laptop/t9",
      name: "pm",
      owner: "owner",
      kind: "subagent",
      bookmark: BOOKMARK,
      confirmed: true,
      session: "sub",
      space: "laptop/sp2",
      tab: "laptop/tb2",
    });
    expect(h.watcher.count).toBe(1);
    // The restored helper is followed like a fresh one: a new reply of its own is a stop notice.
    await until(() => h.calls.some((entry) => entry.args.terminal === "laptop/t9"));
    h.watcher.stopAll();
  });

  it.each([true, false])(
    "reports only receipt placement for restore (placement: %s)",
    async (hasPlacement: boolean) => {
      const placement = hasPlacement
        ? { space: "laptop/sp-fixture", tab: "laptop/tb-fixture" }
        : {};
      const h = harness({
        ...listed(),
        "agent.restore": () => ({ outcome: "restored", terminal: "laptop/t9", ...placement }),
      });
      try {
        const result = await h.run("restore", { bookmark: BOOKMARK });
        expect(result.content[0].text).toContain("herdr:laptop/t9");
        expect(result.details.space).toBe(placement.space);
        expect(result.details.tab).toBe(placement.tab);
        for (const value of Object.values(placement))
          expect(result.content[0].text).toContain(value);
      } finally {
        h.watcher.stopAll();
      }
    },
  );

  it("delivers the restored helper's stop notice", async () => {
    let reply = "restored-reply";
    let at = "2026-11-19T00:00:00Z";
    const h = harness({
      ...listed(),
      "agent.inspect": (args) =>
        args.terminal === "laptop/t9"
          ? timeline("laptop/t9", reply, at)
          : timeline("laptop/t5", "x", at),
    });
    await h.run("restore", { bookmark: BOOKMARK });
    // The old conversation is not a stop; what the helper does after the restore is.
    await quiet(50);
    expect(h.sent.filter((message) => !message.details.reminded)).toHaveLength(0);
    reply = "answered-the-next-request";
    at = new Date(Date.now() + 5).toISOString();
    await until(() =>
      h.sent.some((message) => message.content.includes("answered-the-next-request")),
    );
    const notice = h.sent.find((message) => message.content.includes("answered-the-next-request"));
    expect(notice?.details).toMatchObject({ kind: "subagent", terminal: "laptop/t9" });
    h.watcher.stopAll();
  });

  it("exposes the terminal for an unconfirmed restore without following it", async () => {
    const h = harness({
      ...listed(),
      "agent.restore": () => ({ outcome: "unknown", terminal: "laptop/t12" }),
    });
    await expect(h.run("restore", { bookmark: BOOKMARK })).rejects.toMatchObject({
      code: "HERDR_OUTCOME_UNKNOWN",
      effect: "unknown",
      source: "herdr:laptop/t12",
    });
    expect(h.watcher.count).toBe(0);
  });

  it("reuses the request key when a restore is repeated after an interruption", async () => {
    let attempts = 0;
    const h = harness({
      ...listed(),
      "agent.restore": () => {
        if (++attempts === 1)
          return Object.assign(new Error("lost"), {
            code: "HERDR_OUTCOME_UNKNOWN",
            effect: "unknown",
          });
        h.world.restored = true;
        return {
          outcome: "restored",
          terminal: "laptop/t9",
          name: "pm",
          bookmark: BOOKMARK,
          relation: "subagent",
          confirmed: false,
        };
      },
    });
    await expect(h.run("restore", { bookmark: BOOKMARK }, "r1")).rejects.toMatchObject({
      code: "HERDR_OUTCOME_UNKNOWN",
      effect: "unknown",
    });
    expect(h.watcher.count).toBe(0);
    const result = await h.run("restore", { bookmark: BOOKMARK }, "r2");
    const restores = h.calls.filter((call) => call.name === "agent.restore");
    expect(restores[0].args.requestId).toBe(restores[1].args.requestId);
    expect(result.details).toMatchObject({ confirmed: false, terminal: "laptop/t9" });
    h.watcher.stopAll();
  });

  it("does not ask the App for a bookmark the caller does not have", async () => {
    const h = harness(listed());
    await expect(h.run("restore", { bookmark: "pk-ffffffff" })).rejects.toMatchObject({
      code: "HERDR_PARK_UNKNOWN",
      data: { id: "pk-ffffffff" },
    });
    expect(h.calls.some((call) => call.name === "agent.restore")).toBe(false);
  });

  const refusals: [string, Args][] = [
    ["HERDR_PARK_UNKNOWN", { id: BOOKMARK }],
    ["HERDR_PARK_BUSY", { requestId: "restore-other" }],
    ["HERDR_PARK_SESSION_OPEN", { terminal: "laptop/t12" }],
    ["HERDR_PARK_UNAVAILABLE", { reason: "folder", detail: "/repo is gone" }],
    ["HERDR_PARK_RESTORED_BY_USER", { terminal: "laptop/t12" }],
    ["HERDR_PARK_LAUNCH_FAILED", {}],
  ];
  it.each(refusals)("reports the App's refusal %s with its data", async (code, data) => {
    const h = harness({ ...listed(), "agent.restore": () => refusal(code, data) });
    await expect(h.run("restore", { bookmark: BOOKMARK })).rejects.toMatchObject({
      code,
      effect: "not-applied",
      data,
    });
    expect(h.watcher.count).toBe(0);
  });

  it("fails on an App without the commands, with no effect", async () => {
    const h = harness({ "agent.parked": () => new Error("Unsupported Herdr bridge command") });
    await expect(h.run("restore", { bookmark: BOOKMARK })).rejects.toMatchObject({
      code: "HERDR_PARK_UNSUPPORTED",
      effect: "not-applied",
    });
    expect(h.calls.some((call) => call.name === "agent.restore")).toBe(false);
    expect(h.watcher.count).toBe(0);
  });

  it("follows a restored helper again after a reload, with the kind it had when it was parked", async () => {
    const h = harness();
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "restore",
          isError: false,
          details: {
            terminal: "laptop/t9",
            name: "pm",
            owner: "owner",
            since: 0,
            kind: "replica",
            bookmark: BOOKMARK,
          },
        },
      },
    ];
    h.world.restored = true;
    h.watcher.restore({
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    } as never);
    expect(h.watcher.count).toBe(1);
    await until(() => h.sent.length === 1);
    expect(h.sent[0].details).toMatchObject({ kind: "replica", terminal: "laptop/t9" });
    h.watcher.stopAll();
  });

  it("remembers a park across a reload, until the helper is restored", async () => {
    const h = harness();
    const parked = {
      type: "custom",
      customType: REPLICA_CLOSED,
      data: {
        terminal: "laptop/t5",
        owner: "owner",
        parked: { bookmark: BOOKMARK, name: "pm", terminal: "laptop/t5" },
      },
    };
    const restored = {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "restore",
        isError: false,
        details: {
          terminal: "laptop/t9",
          name: "pm",
          owner: "owner",
          kind: "subagent",
          bookmark: BOOKMARK,
        },
      },
    };
    const reload = (branch: unknown[]) =>
      h.watcher.restore({
        cwd: "/repo",
        ui: { setStatus() {} },
        sessionManager: { getBranch: () => branch, getEntries: () => branch },
      } as never);
    reload([parked]);
    expect(h.service.parkedMark("laptop/t5")).toEqual({ bookmark: BOOKMARK, name: "pm" });
    h.world.restored = true;
    reload([parked, restored]);
    expect(h.service.parkedMark("laptop/t5")).toBeUndefined();
    h.watcher.stopAll();
  });
});
