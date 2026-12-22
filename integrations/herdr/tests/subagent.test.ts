import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ReplicaWatcher, type ReplicaMessageDetails } from "#herdr/replicate.ts";
import { HerdrService, PROFILES, address, profilesText } from "#herdr/service.ts";
import { overlaps, registerSubagent } from "#herdr/subagent.ts";
import { AgentWaiter } from "#herdr/wait.ts";

type Reply = Record<string, unknown> | Error;
/** A Herdr bridge that answers each command from `replies` and records what it was asked. */
function harness(replies: Partial<Record<string, (args: Record<string, unknown>) => Reply>>) {
  const calls: [string, Record<string, unknown>][] = [];
  const events = {
    on() {
      return () => {};
    },
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide({
        version: 1,
        async command(name: string, args: Record<string, unknown>) {
          calls.push([name, args]);
          if (name === "agent.helper-locate") return null;
          if (name === "agent.descendants" && !replies[name])
            return {
              target: { terminal: args.terminal, state: "live", owner: null },
              descendants: [],
            };
          const reply =
            replies[name]?.(args) ??
            (name === "agent.ownership"
              ? { owner: { terminal: "workstation/t1", session: "owner" }, revision: 0 }
              : undefined);
          if (!reply) throw new Error(`unexpected ${name}`);
          if (reply instanceof Error) throw reply;
          return reply;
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
  let tool:
    | {
        parameters: { properties: Record<string, unknown> };
        description: string;
        execute(
          id: string,
          params: Record<string, unknown>,
          signal: undefined,
          update: undefined,
          ctx: unknown,
        ): Promise<{ content: { text: string }[]; details: Record<string, unknown> }>;
      }
    | undefined;
  const pi = {
    events,
    sendMessage(message: { content: string; details: ReplicaMessageDetails }) {
      sent.push(message);
    },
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
  const ctx = { cwd: "/repo", sessionManager: { getSessionId: () => "session-1" } };
  const run = (params: Record<string, unknown>, id = "call-1") => {
    if (!tool) throw new Error("Subagent tool was not registered");
    return tool.execute(id, params, undefined, undefined, ctx);
  };
  if (!tool) throw new Error("Subagent tool was not registered");
  return { service, watcher, sent, calls, run, tool };
}
const live = (terminal: string, status = "working") => ({
  agents: [{ terminal, name: "research", state: "live", status }],
});
// A read does not change a reply's timestamp; the watcher compares consecutive snapshots.
const timeline = (terminal: string, reply: string, at = "2026-11-19T00:00:00Z") => ({
  terminal,
  name: "research",
  state: "live",
  pid: 7,
  session: "sub",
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

describe("workflow profiles", () => {
  it("lists each profile and its details", () => {
    const text = profilesText([
      {
        id: "feature",
        name: "Features",
        description: "New features and changes",
        model: "anthropic/opus",
        thinking: "high",
        fallbackModel: "openai/sol",
      },
      { id: "research", name: "Research", model: "openai/terra", thinking: "low" },
    ]);
    for (const value of [
      "feature",
      "Features",
      "New features and changes",
      "anthropic/opus",
      "high",
      "openai/sol",
      "research",
      "Research",
      "openai/terra",
      "low",
    ])
      expect(text).toContain(value);
  });

  it("reads herdr:profiles fresh from Herdr each time and refuses to change it", async () => {
    let profiles = [{ id: "feature", name: "Features", model: "p/a", thinking: "high" }];
    const h = harness({ "workflow.get": () => ({ version: 1, profiles }) });
    expect(await h.service.read(PROFILES, 3000)).toContain("p/a");
    profiles = [...profiles, { id: "research", name: "Research", model: "p/b", thinking: "low" }];
    expect(await h.service.read(PROFILES, 3000)).toContain("p/b");
    expect(() => address(PROFILES)).toThrow(/UNSUPPORTED_OPERATION/u);
    await expect(h.service.send(PROFILES, "hi")).rejects.toThrow(/UNSUPPORTED_OPERATION/u);
  });
});

describe("subagent", () => {
  it.each([
    [undefined, true],
    ["/repo", true],
    ["/repo/nested", true],
    ["/", true],
    ["/repository", false],
    ["/other", false],
  ])("marks overlapping launch folder %s as guest: %s", async (folder, guest) => {
    const h = harness({
      "agent.subagent": () => ({ outcome: "started", terminal: "t5" }),
      "agent.list": () => live("t5"),
      "agent.inspect": () => timeline("t5", "x"),
    });
    try {
      await h.run({ name: "worker", task: "Do the task", profile: "feature", folder });
      const args = h.calls.find(([name]) => name === "agent.subagent")?.[1];
      expect(args?.guest === true).toBe(guest);
    } finally {
      h.watcher.stopAll();
    }
  });
  it("offers askUser only to visible parents and sends an explicit permission", async () => {
    const previous = process.env.HERDR_HEADLESS;
    try {
      for (const headless of [false, true]) {
        if (headless) process.env.HERDR_HEADLESS = "1";
        else delete process.env.HERDR_HEADLESS;
        const h = harness({
          "agent.subagent": () => ({ outcome: "started", terminal: "t5" }),
          "agent.list": () => live("t5"),
          "agent.inspect": () => timeline("t5", "x"),
        });
        expect("askUser" in h.tool.parameters.properties).toBe(!headless);
        if (headless) expect(h.tool.description.toLowerCase()).toContain("headless");
        for (const askUser of [undefined, false, true]) {
          await h.run({ name: "worker", task: "Do the task", profile: "feature", askUser });
          expect(h.calls.findLast(([name]) => name === "agent.subagent")?.[1].askUser).toBe(
            !headless && askUser === true,
          );
        }
        h.watcher.stopAll();
      }
    } finally {
      if (previous === undefined) delete process.env.HERDR_HEADLESS;
      else process.env.HERDR_HEADLESS = previous;
    }
  });
  it("starts a fresh agent with the chosen profile next to the caller and follows it until it stops", async () => {
    let reply = "thinking";
    let at = new Date().toISOString();
    const h = harness({
      "agent.subagent": () => ({
        outcome: "started",
        terminal: "laptop/t5",
        tab: "laptop/tb5",
        space: "laptop/sp1",
        model: "p/b",
      }),
      "agent.list": () => live("laptop/t5", reply === "thinking" ? "working" : "done"),
      "agent.inspect": () => timeline("laptop/t5", reply, at),
      "agent.send": () => ({ outcome: "submitted" }),
    });
    const result = await h.run({
      name: "research-tooltips",
      task: "Find how GPUI shows tooltips and popovers.",
      profile: "research",
    });
    expect(result.content[0].text).toContain("herdr:laptop/t5");
    expect(result.details).toMatchObject({
      terminal: "laptop/t5",
      name: "research-tooltips",
      owner: "owner",
      kind: "subagent",
      profile: "research",
      model: "p/b",
      folder: "/repo",
    });
    const args = h.calls.find(([name]) => name === "agent.subagent")?.[1];
    // A retried call reuses its launch receipt: the key is the session and the tool call.
    expect(args).toMatchObject({
      requestId: "subagent-session-1-call-1",
      name: "research-tooltips",
      folder: "/repo",
      profile: "research",
    });
    expect(args?.task).toContain("research-tooltips");
    expect(args?.task).toContain("Find how GPUI shows tooltips and popovers.");
    expect(h.watcher.count).toBe(1);
    await until(() => h.calls.some(([name]) => name === "agent.inspect"));
    reply = "tooltips-found; popovers remain";
    at = new Date(Date.now() + 1).toISOString();
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("herdr:laptop/t5");
    expect(h.sent[0].content).toContain("tooltips-found; popovers remain");
    expect(h.sent[0].details).toMatchObject({ kind: "subagent", status: "idle", final: false });
    // The caller steers its sub-agent without reading it first.
    h.service.cursors.forget("owner", "laptop/t5");
    await h.service.send("herdr:laptop/t5", "Finish the popover check.");
    const send = h.calls.find(([name]) => name === "agent.send")?.[1];
    expect(send).toMatchObject({ terminal: "laptop/t5", pid: 7, session: "sub" });
    expect(send?.message).toContain("Finish the popover check.");
    h.watcher.stopAll();
  });

  it.each([true, false])(
    "reports only receipt placement for subagent (placement: %s)",
    async (hasPlacement: boolean) => {
      const placement = hasPlacement
        ? { space: "laptop/sp-fixture", tab: "laptop/tb-fixture" }
        : {};
      const h = harness({
        "agent.subagent": () => ({ outcome: "started", terminal: "laptop/t5", ...placement }),
        "agent.list": () => live("laptop/t5"),
        "agent.inspect": () => timeline("laptop/t5", "x"),
      });
      try {
        const result = await h.run({ name: "worker", task: "Do the task", profile: "feature" });
        expect(result.content[0].text).toContain("herdr:laptop/t5");
        expect(result.details.space).toBe(placement.space);
        expect(result.details.tab).toBe(placement.tab);
        for (const value of Object.values(placement))
          expect(result.content[0].text).toContain(value);
      } finally {
        h.watcher.stopAll();
      }
    },
  );

  it("passes the selected machine and model overrides to Herdr", async () => {
    const h = harness({
      "agent.subagent": () => ({ outcome: "started", terminal: "remote/t5" }),
      "agent.list": () => live("remote/t5"),
      "agent.inspect": () => timeline("remote/t5", "x"),
    });
    await h.run({
      name: "worker",
      task: "Do the task",
      profile: "feature",
      machine: "remote",
      model: "p/model",
      thinking: "low",
      fallbackModel: null,
    });
    expect(h.calls.find(([name]) => name === "agent.subagent")?.[1]).toMatchObject({
      machine: "remote",
      model: "p/model",
      thinking: "low",
      fallbackModel: null,
    });
    h.watcher.stopAll();
  });

  it("reuses a caller-provided launch key for recovery", async () => {
    const h = harness({
      "agent.subagent": () => ({ outcome: "started", terminal: "t5" }),
      "agent.list": () => live("t5"),
      "agent.inspect": () => timeline("t5", "x"),
    });
    await h.run({ name: "worker", task: "Do the task", profile: "feature", requestId: "LPT-123" });
    expect(h.calls.find(([name]) => name === "agent.subagent")?.[1].requestId).toBe("LPT-123");
    h.watcher.stopAll();
  });

  it("lets a sub-agent ask the user only with askUser and reports its wait for the answer", async () => {
    // Only a visible session offers askUser; the session running the test may be headless.
    vi.stubEnv("HERDR_HEADLESS", undefined);
    onTestFinished(() => void vi.unstubAllEnvs());
    let question: string | undefined;
    const replies = () => ({
      "agent.subagent": () => ({ outcome: "started", terminal: "t5" }),
      "agent.list": () => live("t5", question ? "blocked" : "working"),
      "agent.inspect": () => {
        const value = timeline("t5", "Drafted the task.");
        return { ...value, inspection: { ...value.inspection, pendingQuestion: question } };
      },
    });
    const quiet = harness(replies());
    const plain = await quiet.run({ name: "plain", task: "x", profile: "feature" });
    quiet.watcher.stopAll();
    expect(quiet.calls.find(([name]) => name === "agent.subagent")?.[1].task).not.toContain(
      "ask_user",
    );
    expect(plain.details.askUser).toBeUndefined();
    const h = harness(replies());
    const asking = await h.run({ name: "manager", task: "x", profile: "feature", askUser: true });
    expect(h.calls.find(([name]) => name === "agent.subagent")?.[1].task).toContain("ask_user");
    expect(asking.details).toMatchObject({ name: "manager", askUser: true });
    question = "Accept LPT-1 as written?";
    await until(() => h.sent.length === 1);
    expect(h.sent[0].details).toMatchObject({ status: "waiting", final: false });
    expect(h.sent[0].content).toContain("Accept LPT-1 as written?");
    h.watcher.stopAll();
  });

  it("follows this session's sub-agents again after a reload", async () => {
    const h = harness({
      "agent.list": () => live("t5", "done"),
      "agent.inspect": () => timeline("t5", "after-reload"),
    });
    const branch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "subagent",
          isError: false,
          details: { terminal: "t5", name: "research", owner: "owner", since: 0, kind: "subagent" },
        },
      },
    ];
    h.watcher.restore({
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    } as never);
    expect(h.watcher.count).toBe(1);
    await until(() => h.sent.length === 1);
    expect(h.sent[0].details).toMatchObject({ terminal: "t5", name: "research", status: "idle" });
    h.watcher.stopAll();
  });

  it("passes a separate folder and detects overlapping folders", async () => {
    const h = harness({
      "agent.subagent": () => ({ outcome: "started", terminal: "t5" }),
      "agent.list": () => live("t5"),
      "agent.inspect": () => timeline("t5", "x"),
    });
    await h.run({ name: "side", task: "Look around.", profile: "feature", folder: "/elsewhere" });
    expect(h.calls.find(([name]) => name === "agent.subagent")?.[1]).toMatchObject({
      folder: "/elsewhere",
    });
    // A folder inside the caller's, or one that holds it, shares the caller's working tree.
    expect([
      overlaps("/repo", "/repo"),
      overlaps("/repo/pkg", "/repo"),
      overlaps("/", "/repo"),
      overlaps("/repo2", "/repo"),
      overlaps("/repo/..x", "/repo"),
    ]).toEqual([true, true, true, false, true]);
    h.watcher.stopAll();
  });

  it("names the reason when Herdr starts nothing", async () => {
    const refusal = (message: string) => harness({ "agent.subagent": () => new Error(message) });
    await expect(
      refusal(
        "agent.subagent refused: Unknown workflow profile research. Current profiles: feature, bug. Read herdr:profiles for what each is for.",
      ).run({ name: "side", task: "x", profile: "research" }),
    ).rejects.toThrow(/^HERDR_UNKNOWN_PROFILE/u);
    await expect(
      refusal("Unsupported Herdr bridge command").run({
        name: "side",
        task: "x",
        profile: "feature",
      }),
    ).rejects.toThrow(/^HERDR_SUBAGENT_UNSUPPORTED/u);
    await expect(
      refusal("Core request timed out; its effect is unknown.").run({
        name: "side",
        task: "x",
        profile: "feature",
      }),
    ).rejects.toThrow(/^HERDR_SUBAGENT_FAILED/u);
    await expect(
      harness({}).run({ name: "side", task: "x", profile: "feature", folder: "relative" }),
    ).rejects.toThrow(/^HERDR_INVALID_FOLDER/u);
  });

  it("explains recovery for an unknown launch, including a retained receipt", async () => {
    for (const reply of [
      { outcome: "unknown", detail: "lost reply" },
      Object.assign(new Error("lost reply"), { code: "HERDR_OUTCOME_UNKNOWN", effect: "unknown" }),
    ]) {
      const h = harness({ "agent.subagent": () => reply });
      await expect(h.run({ name: "lost-helper", task: "x", profile: "feature" })).rejects.toThrow(
        /lost-helper[\s\S]*herdr:[\s\S]*new requestId/iu,
      );
      h.watcher.stopAll();
    }
  });

  it("does not ask to close an agent whose startup outcome is unknown", async () => {
    const h = harness({ "agent.subagent": () => ({ outcome: "unknown", terminal: "t5" }) });
    await expect(h.run({ name: "lost-helper", task: "x", profile: "feature" })).rejects.toThrow(
      /HERDR_OUTCOME_UNKNOWN[\s\S]*herdr:t5[\s\S]*tame/iu,
    );
    h.watcher.stopAll();
  });

  it("reports a sub-agent whose model failed at startup and leaves it to the caller to close", async () => {
    const h = harness({
      "agent.subagent": () => ({
        outcome: "model-failed",
        terminal: "t5",
        detail: "quota exceeded",
      }),
      "agent.remove": () => ({ outcome: "removed" }),
      "agent.list": () => live("t5", "error"),
      "agent.inspect": () => timeline("t5", "x"),
    });
    await expect(h.run({ name: "side", task: "x", profile: "feature" })).rejects.toThrow(
      /^HERDR_SUBAGENT_NOT_STARTED/u,
    );
    expect(h.watcher.count).toBe(0);
    // It is still the caller's: delete needs no prior read.
    await h.service.remove("herdr:t5");
    expect(h.calls.map(([name]) => name)).toContain("agent.remove");
  });
});
