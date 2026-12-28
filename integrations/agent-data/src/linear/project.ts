import { AgentDataError } from "#agent-data/errors.ts";
import type { LinearOperations } from "./provider.ts";

/** Select the project's lead team, or its only team when there is no lead. */
export async function projectTeam(
  operations: Pick<LinearOperations, "invoke">,
  project: string,
): Promise<string> {
  const receipt = await operations.invoke("get_project", { query: project });
  if (receipt.effect !== "applied" || receipt.error)
    throw new AgentDataError(
      "AGENT_DATA_UNAVAILABLE",
      `Cannot resolve the Linear project: ${receipt.error ?? "no response"}.`,
      receipt.effect,
    );
  const value = receipt.data as Record<string, unknown> | undefined;
  const row = (value?.project ?? value) as Record<string, unknown> | undefined;
  const lead = row?.leadTeam as Record<string, unknown> | undefined;
  if (typeof lead?.key === "string" && lead.key) return lead.key;
  const teams: unknown = row?.teams;
  const only: unknown = Array.isArray(teams) && teams.length === 1 ? teams[0] : undefined;
  if (only && typeof only === "object" && "key" in only && typeof only.key === "string" && only.key)
    return only.key;
  throw new AgentDataError(
    "AGENT_DATA_CONFIG_INVALID",
    "The Linear project has no unambiguous team; configure a project entry with linear.team.",
  );
}
