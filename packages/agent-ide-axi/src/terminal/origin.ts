import type { Host, HostContext } from "agent-ide-host";
import type { TerminalExecutionOrigin } from "./types.ts";

/** Capture native ancestry before a terminal defers work beyond its tool execution. */
export function registerTerminalOrigins(
  host: Pick<Host, "on">,
): (toolCallId: string, context: HostContext) => TerminalExecutionOrigin {
  const roots = new Map<string, string>();
  host.on("tool_call", (event) => {
    const parent = event.parentToolCallId;
    roots.set(
      event.toolCallId,
      parent === undefined ? event.toolCallId : (roots.get(parent) ?? parent),
    );
  });
  host.on("tool_result", (event) => {
    roots.delete(event.toolCallId);
  });
  host.on("agent_end", () => {
    roots.clear();
  });
  host.on("session_shutdown", () => {
    roots.clear();
  });
  return (toolCallId, context) => ({
    toolCallId,
    parentToolCallId: roots.get(toolCallId) ?? toolCallId,
    sessionId: context.sessionManager.getSessionId(),
  });
}
