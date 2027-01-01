import { describe, expect, it } from "vitest";
import { projectTeam } from "#agent-data/linear/project.ts";
import type { LinearOperations } from "#agent-data/linear/provider.ts";

function backend(data: unknown): Pick<LinearOperations, "invoke"> {
  return { invoke: async () => ({ effect: "applied", data }) };
}

describe("Linear project team", () => {
  it("uses the lead team or the single team", async () => {
    expect(
      await projectTeam(backend({ leadTeam: { key: "A" }, teams: [{ key: "B" }] }), "Project"),
    ).toBe("A");
    expect(await projectTeam(backend({ teams: [{ key: "B" }] }), "Project")).toBe("B");
  });
  it("reports a failed lookup and retains its effect", async () => {
    await expect(
      projectTeam(
        { invoke: async () => ({ effect: "not-applied", error: "LINEAR_AUTH_REQUIRED" }) },
        "Project",
      ),
    ).rejects.toMatchObject({ code: "AGENT_DATA_UNAVAILABLE", effect: "not-applied" });
  });
  it("rejects projects without an unambiguous team", async () => {
    await expect(
      projectTeam(backend({ teams: [{ key: "A" }, { key: "B" }] }), "Project"),
    ).rejects.toMatchObject({ code: "AGENT_DATA_CONFIG_INVALID" });
  });
});
