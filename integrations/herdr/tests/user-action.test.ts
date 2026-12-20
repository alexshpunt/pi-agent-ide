import { describe, expect, it, vi } from "vitest";
import { HerdrService } from "#herdr/service.ts";
import { parseUserAction, registerUserActions, userActionText } from "#herdr/user-action.ts";

function setup(owner: { terminal: string; session: string } | null, isAttended?: () => boolean) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const listeners = new Map<string, ((payload: unknown) => void)[]>();
  const events = {
    on(name: string, listener: (payload: unknown) => void) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener]);
      return () => undefined;
    },
    emit(name: string, payload: unknown) {
      if (name === "herdr:bridge") {
        (payload as { provide(api: unknown): void }).provide({
          version: 1,
          origin: async () => ({ terminal: "workstation/t2", pid: 2, session: "helper-session" }),
          async command(command: string, args: Record<string, unknown>) {
            calls.push({ name: command, args });
            if (command === "agent.ownership") return { owner, revision: 1 };
            if (command === "agent.inspect")
              return {
                terminal: args.terminal,
                state: "live",
                pid: 1,
                session: "owner-session",
                inspection: { busy: false, events: [] },
              };
            if (command === "agent.send") return { outcome: "submitted" };
            if (command === "agent.list")
              return { agents: [{ terminal: "workstation/t2", name: "exec-x" }] };
            throw new Error(`Unexpected command ${command}`);
          },
        });
        return;
      }
      for (const listener of listeners.get(name) ?? []) listener(payload);
    },
  };
  const log = vi.fn();
  const service = new HerdrService({ events }, () => "helper-session", {
    HC_TERMINAL_ID: "t2",
  });
  registerUserActions({ events }, service, log, isAttended);
  const sent = () =>
    calls.filter((call) => call.name === "agent.send").map((call) => String(call.args.message));
  return { events, calls, log, sent };
}

const owner = { terminal: "workstation/t1", session: "owner-session" };

describe("a user action in the mini GUI", () => {
  it("tells the owner about a stop, as a message from the helper that names the agent and turn", async () => {
    const h = setup(owner);
    h.events.emit("herdr:user-action", { version: 1, action: "stop", turn: 4 });
    await vi.waitFor(() => expect(h.sent()).toHaveLength(1));

    const send = h.calls.find((call) => call.name === "agent.send");
    expect(send?.args).toMatchObject({
      terminal: "workstation/t1",
      pid: 1,
      session: "owner-session",
    });
    expect(h.sent()[0]).toMatch(/^<hc from="workstation\/t2 exec-x">/u);
    expect(h.sent()[0]).toContain("exec-x");
    expect(h.sent()[0]).toContain("stopped");
    expect(h.sent()[0]).toContain("4");
    expect(h.log).not.toHaveBeenCalled();
  });

  it("drops forwards while the user is attending the helper", async () => {
    let attended = false;
    const h = setup(owner, () => attended);
    attended = true;
    h.events.emit("herdr:user-action", { version: 1, action: "stop", turn: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.sent()).toEqual([]);
    attended = false;
    h.events.emit("herdr:user-action", { version: 1, action: "stop", turn: 2 });
    await vi.waitFor(() => expect(h.sent()).toHaveLength(1));
  });

  it("names the text of a send and the process of a kill", async () => {
    const h = setup(owner);
    h.events.emit("herdr:user-action", { version: 1, action: "send", text: "try\nthe other way" });
    h.events.emit("herdr:user-action", { version: 1, action: "kill", address: "shell:watch" });
    await vi.waitFor(() => expect(h.sent()).toHaveLength(2));

    expect(h.sent()[0]).toContain("exec-x");
    expect(h.sent()[0]).toContain("try the other way");
    expect(h.sent()[1]).toContain("shell:watch");
    expect(h.sent()[1]).toContain("killed");
  });

  it("delivers notices in the order the actions happened", async () => {
    const h = setup(owner);
    for (const turn of [1, 2, 3, 4, 5])
      h.events.emit("herdr:user-action", { version: 1, action: "stop", turn });
    await vi.waitFor(() => expect(h.sent()).toHaveLength(5));

    expect(h.sent().map((message) => /turn (\d)/u.exec(message)?.[1])).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
    ]);
  });

  it("drops the notice with a log line when the agent has no owner", async () => {
    const h = setup(null);
    h.events.emit("herdr:user-action", { version: 1, action: "stop" });
    await vi.waitFor(() => expect(h.log).toHaveBeenCalledTimes(1));

    expect(h.sent()).toEqual([]);
  });

  it("logs a failed delivery and ignores a malformed event without throwing", async () => {
    const h = setup({ terminal: "workstation/t1", session: "replaced-session" });
    expect(() => {
      h.events.emit("herdr:user-action", { version: 1, action: "teleport" });
      h.events.emit("herdr:user-action", { version: 1, action: "send" });
      h.events.emit("herdr:user-action", null);
    }).not.toThrow();
    h.events.emit("herdr:user-action", { version: 1, action: "stop" });
    await vi.waitFor(() => expect(h.log).toHaveBeenCalledTimes(4));

    expect(h.sent()).toEqual([]);
  });
});

describe("user action payloads", () => {
  it("accepts only well-formed version 1 actions", () => {
    expect(parseUserAction({ version: 1, action: "stop" })).toEqual({ version: 1, action: "stop" });
    expect(parseUserAction({ version: 1, action: "stop", turn: "t3" })).toMatchObject({
      turn: "t3",
    });
    expect(parseUserAction({ version: 1, action: "send", text: "  " })).toBeUndefined();
    expect(parseUserAction({ version: 1, action: "kill" })).toBeUndefined();
    expect(parseUserAction({ version: 2, action: "stop" })).toBeUndefined();
  });

  it("bounds the text of a send", () => {
    const text = userActionText("exec-x", { version: 1, action: "send", text: "x".repeat(5000) });
    expect(text.length).toBeLessThan(700);
  });
});
