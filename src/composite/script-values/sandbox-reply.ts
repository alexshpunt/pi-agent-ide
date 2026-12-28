import type { JsonValue } from "@earendil-works/pi-ai";

import type { ScriptValue } from "./types.ts";

/** The reply for the sandbox side of a tool, which turns a failure into an exception. */
const sandboxReply: Omit<ScriptValue, "schema"> = {
  project: ({ outcome }) => replyOf(outcome) ?? null,
  succeeded: ({ outcome }) => replyOf(outcome) !== undefined,
};

// The schemas tell what the sandbox function returns to the script, not the reply that it gets.
export const editValue: ScriptValue = { ...sandboxReply, schema: { type: "boolean" } };
export const tmuxValue: ScriptValue = { ...sandboxReply, schema: { type: "string" } };
export const lspValue: ScriptValue = { ...sandboxReply, schema: {} };
export const shellValue: ScriptValue = {
  ...sandboxReply,
  schema: {
    type: "object",
    properties: {
      output: { type: "string" },
      exit_code: { type: "number" },
      session: { type: "string" },
    },
    required: ["output", "session"],
    additionalProperties: false,
  },
};

export function replyOf(outcome: unknown): JsonValue | undefined {
  if (outcome === null || typeof outcome !== "object" || !("data" in outcome)) return undefined;
  const { data } = outcome;
  if (data === null || typeof data !== "object" || !("reply" in data)) return undefined;
  return data.reply as JsonValue;
}
