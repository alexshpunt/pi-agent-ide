import { describe, expect, it } from "vitest";
import { ReplicaWatcher, type ReplicaMessageDetails } from "#herdr/replicate.ts";
import { HerdrService, hcTag, senderOf } from "#herdr/service.ts";
import { registerSubagent } from "#herdr/subagent.ts";
import { AgentWaiter } from "#herdr/wait.ts";

type Handler = (args: Record<string, unknown>) => unknown;
/** A Herdr bridge that answers from `replies` and records every command. */
function bridge(replies: Record<string, Handler>) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide({
        version: 1,
        async command(name: string, args: Record<string, unknown>) {
          calls.push({ name, args });
          const reply = replies[name]?.(args);
          if (reply === undefined) throw new Error(`unexpected ${name}`);
          if (reply instanceof Error) throw reply;
          return reply;
        },
      });
    },
  };
  return { events, calls };
}
// Repeated inspections must describe the same reply, not create a new event each poll.
const replyAt = new Date(Date.now() + 86_400_000).toISOString();
const inspection = (terminal: string, reply = "reply") => ({
  terminal,
  name: "peer",
  state: "live",
  pid: 7,
  session: "s7",
  inspection: {
    busy: false,
    failed: false,
    omitted: { calls: 0, reasoning: 0 },
    events: [{ kind: "reply", at: replyAt, text: reply }],
  },
});
const self = { terminal: "laptop/t3", name: "conductor", state: "live", status: "working" };
const sentMessages = (calls: { name: string; args: Record<string, unknown> }[]) =>
  calls.filter((call) => call.name === "agent.send").map((call) => call.args.message);

describe("the sender tag", () => {
  it("is the form circus send uses", () => {
    expect(hcTag("t3 lead", "Review x.rs")).toBe('<hc from="t3 lead">Review x.rs</hc>');
    expect(hcTag(undefined, "plain")).toBe("plain");
    expect(senderOf("t3", "lead")).toBe("t3 lead");
    expect(senderOf("t3", "t3")).toBe("t3");
    expect(senderOf("t3")).toBe("t3");
  });

  it("keeps a name from breaking out of the attribute", () => {
    expect(hcTag('t3 "a"\nb', "x")).toBe(`<hc from="t3 'a' b">x</hc>`);
  });
});

describe("a message written to an agent", () => {
  const env = { HC_TERMINAL_ID: "t3" };
  async function sendTo(replies: Record<string, Handler>, environment = env) {
    const b = bridge({
      "agent.inspect": (args) => inspection(String(args.terminal)),
      "agent.send": () => ({ outcome: "submitted" }),
      ...replies,
    });
    const service = new HerdrService({ events: b.events } as never, () => "owner", environment);
    await service.read("herdr:laptop/t7", 3000);
    return { service, calls: b.calls };
  }

  it("names the sending agent by its listed address and name", async () => {
    const { service, calls } = await sendTo({ "agent.list": () => ({ agents: [self] }) });
    await service.send("herdr:laptop/t7", "Please review x.rs");
    expect(sentMessages(calls)).toEqual(['<hc from="laptop/t3 conductor">Please review x.rs</hc>']);
  });

  it("uses the caller's exact origin when terminal IDs collide across machines", async () => {
    const b = bridge({
      "agent.list": () => ({ agents: [self, { terminal: "t3", name: "local" }] }),
    });
    const events = {
      emit(name: string, request: { provide(api: unknown): void }) {
        b.events.emit(name, {
          provide(api) {
            request.provide({ ...(api as object), origin: async () => ({ terminal: "t3" }) });
          },
        });
      },
    };
    const service = new HerdrService({ events } as never, () => "owner", env);
    expect(await service.sender()).toBe("t3 local");
  });

  it("does not attribute a sender to another machine when origin is unavailable and IDs collide", async () => {
    const b = bridge({
      "agent.list": () => ({ agents: [self, { terminal: "t3", name: "local" }] }),
    });
    const service = new HerdrService({ events: b.events } as never, () => "owner", env);
    expect(await service.sender()).toBe("t3");
  });

  it("looks the sender up once for a series of messages", async () => {
    const { service, calls } = await sendTo({ "agent.list": () => ({ agents: [self] }) });
    await service.send("herdr:laptop/t7", "one");
    await service.send("herdr:laptop/t7", "two");
    expect(calls.filter((call) => call.name === "agent.list")).toHaveLength(1);
    expect(sentMessages(calls)).toHaveLength(2);
  });

  it("still names the sender by its terminal when Herdr cannot list agents", async () => {
    const { service, calls } = await sendTo({ "agent.list": () => new Error("queue full") });
    await service.send("herdr:laptop/t7", "hello");
    expect(sentMessages(calls)).toEqual(['<hc from="t3">hello</hc>']);
  });

  it("sends the text as it is outside a Herdr terminal", async () => {
    const { service, calls } = await sendTo({}, { HC_TERMINAL_ID: "" });
    await service.send("herdr:laptop/t7", "hello");
    expect(sentMessages(calls)).toEqual(["hello"]);
    expect(calls.some((call) => call.name === "agent.list")).toBe(false);
  });

  it("refuses an empty message before tagging it", async () => {
    const { service, calls } = await sendTo({ "agent.list": () => ({ agents: [self] }) });
    await expect(service.send("herdr:laptop/t7", "  ")).rejects.toMatchObject({
      code: "HERDR_INVALID_MESSAGE",
    });
    expect(sentMessages(calls)).toEqual([]);
  });
});

describe("what a followed agent reports and what a caller launches", () => {
  const replies = (extra: Record<string, Handler> = {}) => ({
    "agent.list": () => ({
      agents: [self, { terminal: "laptop/t5", name: "research", state: "live", status: "done" }],
    }),
    "agent.inspect": (args: Record<string, unknown>) =>
      inspection(String(args.terminal), "found it"),
    "agent.ownership": () => ({ owner: { terminal: "laptop/t3", session: "owner" }, revision: 1 }),
    ...extra,
  });
  function setup(handlers: Record<string, Handler>) {
    const b = bridge(handlers);
    const service = new HerdrService({ events: b.events } as never, () => "owner", {
      HC_TERMINAL_ID: "t3",
    });
    const waiter = new AgentWaiter(service, async () => 3000, {
      pollMs: 1,
      sendGraceMs: 5000,
      maxFailures: 50,
    });
    const sent: { content: string; details: ReplicaMessageDetails }[] = [];
    let tool: { execute(...args: unknown[]): Promise<unknown> } | undefined;
    const pi = {
      events: { on: () => () => {} },
      sendMessage: (message: { content: string; details: ReplicaMessageDetails }) =>
        sent.push(message),
      appendEntry() {},
      registerTool(definition: typeof tool) {
        tool = definition;
      },
    };
    const watcher = new ReplicaWatcher(pi as never, waiter, () => "owner", {
      startupMs: 2000,
      restoreMs: 200,
    });
    registerSubagent(pi as never, watcher, () => "owner");
    return {
      b,
      waiter,
      watcher,
      sent,
      tool() {
        if (!tool) throw new Error("Subagent tool was not registered");
        return tool;
      },
    };
  }
  const until = async (check: () => boolean) => {
    const end = Date.now() + 3000;
    while (!check()) {
      if (Date.now() > end) throw new Error("condition not reached");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };

  it("tags a sub-agent's first task with the agent that started it and its report with the sub-agent", async () => {
    const h = setup(
      replies({ "agent.subagent": () => ({ outcome: "started", terminal: "laptop/t5" }) }),
    );
    await h
      .tool()
      .execute(
        "call-1",
        { name: "research", task: "Find tooltips.", profile: "research" },
        undefined,
        undefined,
        { cwd: "/repo", sessionManager: { getSessionId: () => "session-1" } },
      );
    const task = String(h.b.calls.find((call) => call.name === "agent.subagent")?.args.task);
    expect(task.startsWith('<hc from="laptop/t3 conductor">')).toBe(true);
    expect(task.endsWith("</hc>")).toBe(true);
    expect(task).toContain("Find tooltips.");
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content.startsWith('<hc from="laptop/t5 research">')).toBe(true);
    expect(h.sent[0].content).toContain("found it");
    expect(h.sent[0].content.endsWith("</hc>")).toBe(true);
    h.watcher.stopAll();
  });

  it("names every agent a wait reports", async () => {
    const h = setup(
      replies({
        "agent.list": () => ({
          agents: [
            { terminal: "laptop/t5", name: "research", state: "live", status: "done" },
            { terminal: "laptop/t6", name: "review", state: "live", status: "done" },
          ],
        }),
      }),
    );
    const targets = await h.waiter.resolve(["herdr:laptop/t5", "herdr:laptop/t6"]);
    const result = await h.waiter.runFrom(targets, new AbortController().signal, "/repo");
    expect(result.from).toBe("laptop/t5 peer, laptop/t6 peer");
    expect(result.text).toContain("herdr:laptop/t5");
  });
});
