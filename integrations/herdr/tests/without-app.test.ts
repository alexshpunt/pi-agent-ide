import { describe, expect, it } from "vitest";
import { HerdrService } from "#herdr/service.ts";

/** Nobody answers the request for the bridge, because Herdr App does not run this Pi. */
const launchWithoutApp = (env: Record<string, string>) =>
  new HerdrService({ events: { emit() {} } } as never, () => "owner", env).command(
    "agent.subagent",
    {},
    "herdr:",
  );

describe("a tool without Herdr App", () => {
  it("names circus in a terminal of Herdr Core", async () => {
    await expect(launchWithoutApp({ HC_TERMINAL_ID: "t1" })).rejects.toThrow("circus --skill");
  });
  it("asks for a Herdr terminal elsewhere", async () => {
    await expect(launchWithoutApp({})).rejects.toThrow("Run Pi in a Herdr terminal");
  });
});
