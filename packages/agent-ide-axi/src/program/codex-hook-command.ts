import { json } from "node:stream/consumers";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { type AfterCall, afterCallOutput } from "#src/agent-hooks/agent-hooks.ts";
import { postToSocket } from "#src/core/socket-request.ts";
import { type CodexPlace, sessionAddress, type TurnEnded } from "#src/agent-hooks/codex/address.ts";

const HookInput = Type.Union([
  Type.Object({
    hook_event_name: Type.Union([Type.Literal("Stop"), Type.Literal("Interrupt")]),
    session_id: Type.String(),
  }),
  Type.Object({
    hook_event_name: Type.Literal("PostToolUse"),
    session_id: Type.String(),
    tool_use_id: Type.String(),
  }),
]);

/** Runs a hook of Codex. Without the MCP server it does nothing. */
export async function runCodexHookCommand(): Promise<void> {
  const input = Value.Parse(HookInput, await json(process.stdin));
  const address = sessionAddress(input.session_id);
  if (input.hook_event_name === "PostToolUse") {
    const { CODEX_HOME: home, CODEX_MANAGED_PACKAGE_ROOT: npmPackage } = process.env;
    const place: CodexPlace = { home, npmPackage };
    const call = { call: input.tool_use_id, place };
    const { status, body } = await postToSocket(address, "/after-call", call);
    if (status !== 200) return;
    process.stdout.write(afterCallOutput(input.hook_event_name, JSON.parse(body) as AfterCall));
    return;
  }
  const end: TurnEnded = { stopped: input.hook_event_name === "Interrupt" };
  const { status, body } = await postToSocket(address, "/turn-ended", end);
  // Codex goes on with the reason as its next input.
  if (status === 200 && body !== "")
    process.stdout.write(JSON.stringify({ decision: "block", reason: body }));
}
