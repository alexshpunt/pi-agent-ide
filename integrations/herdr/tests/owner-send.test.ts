import { describe, expect, it } from "vitest";
import { HerdrService } from "#herdr/service.ts";

function setup() {
  let holder: { terminal: string; session: string } | null = {
    terminal: "workstation/t1",
    session: "owner-session",
  };
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide({
        version: 1,
        origin: async () => ({ terminal: "workstation/t2", pid: 2, session: "helper-session" }),
        async command(name: string, args: Record<string, unknown>) {
          calls.push({ name, args });
          if (name === "agent.ownership") return { owner: holder, revision: 1 };
          if (name === "agent.inspect")
            return {
              terminal: args.terminal,
              state: "live",
              pid: 1,
              session: "owner-session",
              inspection: { busy: false, events: [] },
            };
          if (name === "agent.send") return { outcome: "submitted" };
          if (name === "agent.list") return { agents: [] };
          throw new Error(`Unexpected command ${name}`);
        },
      });
    },
  };
  return {
    service: new HerdrService({ events } as never, () => "helper-session", {
      HC_TERMINAL_ID: "t2",
    }),
    calls,
    setHolder(value: typeof holder) {
      holder = value;
    },
  };
}

describe("a helper writing to its owner", () => {
  it("sends without reading the current owner and stops after release or transfer", async () => {
    const h = setup();
    await h.service.send("herdr:workstation/t1", "first");
    expect(h.calls.filter((call) => call.name === "agent.send")).toHaveLength(1);
    expect(h.calls.find((call) => call.name === "agent.send")?.args).toMatchObject({
      pid: 1,
      session: "owner-session",
    });
    h.setHolder(null);
    await expect(h.service.send("herdr:workstation/t1", "after release")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
    });
    h.setHolder({ terminal: "workstation/t3", session: "other-session" });
    await expect(h.service.send("herdr:workstation/t1", "after transfer")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
    });
    expect(h.calls.filter((call) => call.name === "agent.send")).toHaveLength(1);
  });

  it("refuses a different session or a same-named terminal on another machine", async () => {
    const h = setup();
    h.setHolder({ terminal: "workstation/t1", session: "replacement" });
    await expect(h.service.send("herdr:workstation/t1", "stale")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
    });
    h.setHolder({ terminal: "elsewhere/t1", session: "owner-session" });
    await expect(h.service.send("herdr:workstation/t1", "wrong machine")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
    });
    expect(h.calls.some((call) => call.name === "agent.send")).toBe(false);
  });
  it("does not extend the owner write exemption to deleting the owner", async () => {
    const h = setup();
    await expect(h.service.remove("herdr:workstation/t1")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
    });
    expect(h.calls.some((call) => call.name === "agent.remove")).toBe(false);
  });
});
