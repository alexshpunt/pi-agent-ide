import { describe, expect, it } from "vitest";
import { HerdrService } from "#herdr/service.ts";

function setup(
  agents = ["workstation/t1", "workstation/t2", "workstation/t3", "other/t4"],
  origin?: string,
  machines = ["other", "empty"],
) {
  const sends: { terminal: string; message: string }[] = [];
  const owners: Record<string, string | null> = {};
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      request.provide({
        version: 1,
        ...(origin ? { origin: async () => ({ terminal: origin }) } : {}),
        async command(name: string, args: Record<string, unknown>) {
          if (name === "agent.list") return { agents: agents.map((terminal) => ({ terminal })) };
          if (name === "machine.list")
            return {
              local: { name: "workstation", id: "local-id" },
              machines: machines.map((name) => ({ name })),
            };
          if (name === "agent.inspect")
            return {
              terminal: args.terminal,
              pid: 1,
              session: "session",
              inspection: { busy: false, events: [] },
            };
          if (name === "agent.ownership")
            return {
              owner:
                owners[String(args.terminal)] === null
                  ? null
                  : {
                      session: owners[String(args.terminal)] ?? "owner",
                      terminal: "workstation/t1",
                    },
              revision: 1,
            };
          if (name === "agent.send") {
            if (args.terminal === "workstation/t3")
              throw Object.assign(new Error("refused"), {
                code: "HERDR_NOT_SUBMITTED",
                effect: "not-applied",
                reason: "refused",
              });
            sends.push({ terminal: String(args.terminal), message: String(args.message) });
            return {};
          }
          throw new Error(`unexpected ${name}`);
        },
      });
    },
  };
  return {
    service: new HerdrService({ events } as never, () => "owner", { HC_TERMINAL_ID: "t1" }),
    sends,
    owners,
  };
}

describe("broadcast", () => {
  it("sends to the listed agents except the sender and reports partial refusal", async () => {
    const { service, sends } = setup();
    const results = await service.broadcast("herdr:", "fixture");
    expect(results.map(({ terminal, outcome }) => [terminal, outcome])).toEqual([
      ["workstation/t2", "delivered"],
      ["workstation/t3", "refused"],
      ["other/t4", "delivered"],
    ]);
    expect(sends.map(({ terminal }) => terminal)).toEqual(["workstation/t2", "other/t4"]);
    expect(sends.every(({ message }) => message === '<hc from="workstation/t1">fixture</hc>')).toBe(
      true,
    );
  });
  it("uses the App origin to exclude the sender when machine terminal IDs collide", async () => {
    const agents = ["workstation/t1", "other/t1"];
    const identified = setup(agents, "other/t1");
    expect(
      (await identified.service.broadcast("herdr:", "fixture")).map((result) => result.terminal),
    ).toEqual(["workstation/t1"]);
    const unknown = setup(agents);
    await expect(unknown.service.broadcast("herdr:", "fixture")).rejects.toMatchObject({
      code: "HERDR_UNAVAILABLE",
    });
    expect(unknown.sends).toEqual([]);
  });
  it("refuses a machine and terminal collision and names explicit alternatives", async () => {
    const { service, sends } = setup(["t1", "t7", "t7/t8"], "t1", ["t7"]);
    await expect(service.isBroadcast("herdr:t7")).rejects.toMatchObject({
      code: "HERDR_AMBIGUOUS_ADDRESS",
    });
    expect(sends).toEqual([]);
    expect(await service.isBroadcast("herdr:@terminal/t7")).toBe(false);
    expect(await service.isBroadcast("herdr:@machine/t7")).toBe(true);
    expect(
      (await service.broadcast("herdr:@machine/t7", "fixture")).map((item) => item.terminal),
    ).toEqual(["t7/t8"]);
  });
  it("refuses a collision appearing between address resolution and the recipient snapshot", async () => {
    const agents = ["workstation/t1", "t7/t8"];
    const { service, sends } = setup(agents, "workstation/t1", ["t7"]);
    expect(await service.isBroadcast("herdr:t7")).toBe(true);
    agents.push("workstation/t7");
    await expect(service.broadcast("herdr:t7", "fixture")).rejects.toMatchObject({
      code: "HERDR_AMBIGUOUS_ADDRESS",
    });
    expect(sends).toEqual([]);
  });
  it("includes bare local terminal addresses in a local-machine broadcast", async () => {
    const { service } = setup(["t1", "t2", "other/t4"], "t1");
    expect(
      (await service.broadcast("herdr:workstation", "fixture")).map((item) => item.terminal),
    ).toEqual(["t2"]);
  });
  it("reports an uncertain send without retrying it", async () => {
    let attempts = 0;
    const events = {
      emit(_name: string, request: { provide(api: unknown): void }) {
        request.provide({
          version: 1,
          origin: async () => ({ terminal: "t1" }),
          async command(name: string, args: Record<string, unknown>) {
            if (name === "agent.list") return { agents: [{ terminal: "t1" }, { terminal: "t2" }] };
            if (name === "agent.inspect")
              return {
                terminal: args.terminal,
                pid: 1,
                session: "s",
                inspection: { busy: false, events: [] },
              };
            if (name === "agent.send") {
              attempts++;
              throw new Error("waiting for the user; message was not sent");
            }
            throw new Error("Unexpected command");
          },
        });
      },
    };
    const service = new HerdrService({ events } as never, () => "owner", {});
    expect(await service.broadcast("herdr:", "fixture")).toEqual([
      { terminal: "t2", outcome: "unknown" },
    ]);
    expect(attempts).toBe(1);
  });
  it("refuses helpers whose ownership has been released or transferred", async () => {
    const { service, sends, owners } = setup();
    service.adopt("workstation/t2");
    service.adopt("other/t4");
    owners["workstation/t2"] = null;
    owners["other/t4"] = "another-session";
    expect(await service.broadcast("herdr:@helpers", "fixture")).toMatchObject([
      { terminal: "workstation/t2", outcome: "refused" },
      { terminal: "other/t4", outcome: "refused" },
    ]);
    expect(sends).toEqual([]);
  });
  it("resolves an unambiguous bare helper address without messaging a similarly numbered agent", async () => {
    const unique = setup(["workstation/t1", "other/t4"]);
    unique.service.adopt("t4");
    expect(await unique.service.broadcast("herdr:@helpers", "fixture")).toMatchObject([
      { terminal: "other/t4", outcome: "delivered" },
    ]);
    const ambiguous = setup(["workstation/t1", "workstation/t4", "other/t4"]);
    ambiguous.service.adopt("t4");
    expect(await ambiguous.service.broadcast("herdr:@helpers", "fixture")).toMatchObject([
      { terminal: "t4", outcome: "refused" },
    ]);
    expect(ambiguous.sends).toEqual([]);
  });
  it("limits machine and helper broadcasts and refuses unknown machines", async () => {
    const { service } = setup();
    service.adopt("workstation/t2");
    service.adopt("other/t4");
    expect(
      (await service.broadcast("herdr:workstation", "fixture")).map((r) => r.terminal),
    ).toEqual(["workstation/t2", "workstation/t3"]);
    expect((await service.broadcast("herdr:@helpers", "fixture")).map((r) => r.terminal)).toEqual([
      "workstation/t2",
      "other/t4",
    ]);
    expect(await service.broadcast("herdr:empty", "fixture")).toEqual([]);
    await expect(service.broadcast("herdr:missing", "fixture")).rejects.toMatchObject({
      code: "HERDR_UNKNOWN_MACHINE",
    });
  });
});
