import type { JsonValue } from "@earendil-works/pi-ai";
import type { ToolResult } from "agent-ide-host";

/** The result of a tool behind a script function: `text` is for the person, `reply` for the script. */
export function scriptResult<T>(
  reply: Readonly<Record<string, unknown>>,
  text: string,
  details: T,
): ToolResult<T> {
  return {
    content: [{ type: "text", text }],
    details,
    structuredContent: reply as Record<string, JsonValue>,
    ...("failed" in reply && { isError: true }),
  };
}
