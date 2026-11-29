import { describe, expect, it } from "vitest";
import { HerdrService } from "#herdr/service.ts";

function setup(
  agents = ["workstation/t1", "workstation/t2", "workstation/t3", "other/t4"],
  origin?: string,
) {
  const sends: { terminal: string; message: string }[] = [];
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
              machines: [{ name: "other" }, { name: "empty" }],
            };
          if (name === "agent.inspect")
            return {
              terminal: args.terminal,
              pid: 1,
              session: "session",
              inspection: { busy: false, events: [] },
            };
          if (name === "agent.send") {
            if (args.terminal === "workstation/t3") throw new Error("waiting for the user");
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
  };
}

describe("broadcast", () => {
  it("sends to the listed agents except the sender and reports partial refusal", async () => {
    const { service, sends } = setup();
    const results = await service.broadcast("herdr:", "fixture");
    expect(results.map(({ terminal, outcome }) => [terminal, outcome])).toEqual([
      ["workstation/t2", "submitted"],
      ["workstation/t3", "refused"],
      ["other/t4", "submitted"],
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
