import { json } from "node:stream/consumers";
import { Type } from "typebox";
import { Value } from "typebox/value";

import { type AfterCall, type NextNews, pluginAddress } from "#src/claude-code/plugin-address.ts";
import { postToSocket } from "#src/core/socket-request.ts";

/** Claude Code wakes the agent when a hook in the background ends with this code. */
const WAKE = 2;

const HookInput = Type.Union([
  Type.Object({ hook_event_name: Type.Literal("Stop") }),
  Type.Object({
    hook_event_name: Type.Union([Type.Literal("PostToolUse"), Type.Literal("PostToolUseFailure")]),
    tool_use_id: Type.String(),
    /** Only in a subagent. */
    agent_id: Type.Optional(Type.String()),
  }),
]);

/** Runs a hook of the Claude Code plugin and gives its exit code. Without the MCP server it does nothing. */
export async function runClaudeHookCommand(): Promise<number> {
  const input = Value.Parse(HookInput, await json(process.stdin));
  const address = pluginAddress(process.env.CLAUDE_PID ?? process.ppid);
  if (input.hook_event_name === "Stop") {
    const request: NextNews = { onlyWhileBusy: process.env.CLAUDE_CODE_SESSION_ATTENDED !== "1" };
    const { status, body } = await postToSocket(address, "/next-news", request);
    if (status !== 200) return 0;
    process.stderr.write(body);
    return WAKE;
  }
  const { status, body } = await postToSocket(address, "/after-call", {
    call: input.tool_use_id,
    // The background commands of the main agent do not concern a subagent.
    takesNews: input.agent_id === undefined,
  });
  if (status !== 200) return 0;
  const { diff, news } = JSON.parse(body) as AfterCall;
  process.stdout.write(
    JSON.stringify({
      // The name of the hook stands in front of the message.
      ...(diff === "" ? {} : { systemMessage: `\n${diff}` }),
      ...(news === ""
        ? {}
        : {
            hookSpecificOutput: {
              hookEventName: input.hook_event_name,
              additionalContext: news,
            },
          }),
    }),
  );
  return 0;
}
