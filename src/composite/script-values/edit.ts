import type { JsonValue } from "@earendil-works/pi-ai";

import type { ScriptValue } from "./types.ts";

/** The reply for the sandbox side of `edit`, which turns a failure into an exception. */
export const editValue: ScriptValue = {
  // What the sandbox function returns to the script, not the reply that it gets.
  schema: { type: "boolean" },
  project: ({ outcome }) => replyOf(outcome) ?? null,
  succeeded: ({ outcome }) => replyOf(outcome) !== undefined,
};

function replyOf(outcome: unknown): JsonValue | undefined {
  if (outcome === null || typeof outcome !== "object" || !("data" in outcome)) return undefined;
  const { data } = outcome;
  if (data === null || typeof data !== "object" || !("reply" in data)) return undefined;
  return data.reply as JsonValue;
}
