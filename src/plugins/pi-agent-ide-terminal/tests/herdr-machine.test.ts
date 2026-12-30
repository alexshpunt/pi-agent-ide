import { describe, expect, it } from "vitest";
import type { SshTarget } from "agent-ide-axi/backend/ssh";
import { resolveHerdrMachine } from "#src/plugins/pi-agent-ide-terminal/src/herdr-machine.ts";

const target: SshTarget = { id: "pi-name", host: "alice@box", workspace: "/work" };
const features = [
  "run_attach",
  "observer_input",
  "loss_notifications",
  "paint_end",
  "resize_notifications",
  "input_notifications",
];
const machine = { name: "herdr-name", target: "alice@box", via: false, features };

function core(result: unknown) {
  return {
    call: async (method: string, params: Record<string, unknown>) => {
      expect(method).toBe("machine.list");
      expect(params).toEqual({});
      return result;
    },
  };
}

describe("Herdr machine mapping", () => {
  it("routes by the configured SSH destination, returning the Herdr name and supported features", async () => {
    expect(await resolveHerdrMachine(core({ machines: [machine] }), target)).toEqual({
      name: "herdr-name",
      missingFeatures: [],
    });
  });

  it("reports missing features for a known route", async () => {
    expect(
      await resolveHerdrMachine(
        core({ machines: [{ ...machine, features: ["run_attach", "paint_end"] }] }),
        target,
      ),
    ).toEqual({
      name: "herdr-name",
      missingFeatures: [
        "observer_input",
        "loss_notifications",
        "resize_notifications",
        "input_notifications",
      ],
    });
    expect(
      await resolveHerdrMachine(core({ machines: [{ ...machine, features: [] }] }), target),
    ).toEqual({ name: "herdr-name", missingFeatures: features });
  });

  it("does not infer a match from names, hostnames, command routes or a different SSH config", async () => {
    const candidates = [
      { ...machine, name: "pi-name", target: "other", host: "alice@box" },
      { ...machine, name: "via", via: true },
    ];
    expect(await resolveHerdrMachine(core({ machines: candidates }), target)).toBeUndefined();
    expect(
      await resolveHerdrMachine(core({ machines: [machine] }), {
        ...target,
        configFile: "/other/config",
      }),
    ).toBeUndefined();
  });

  it("does not choose between multiple matching routes", async () => {
    expect(
      await resolveHerdrMachine(
        core({ machines: [machine, { ...machine, name: "second" }] }),
        target,
      ),
    ).toBeUndefined();
  });

  it("reports malformed responses and propagates lookup errors, rather than treating them as no match", async () => {
    await expect(
      resolveHerdrMachine(core({ machines: [{ ...machine, via: "false" }] }), target),
    ).rejects.toBeInstanceOf(Error);
    await expect(
      resolveHerdrMachine(core({ machines: [{ ...machine, features: null }] }), target),
    ).rejects.toBeInstanceOf(Error);
    const failure = new Error("offline");
    await expect(
      resolveHerdrMachine(
        {
          call: async () => {
            throw failure;
          },
        },
        target,
      ),
    ).rejects.toBe(failure);
  });
});
