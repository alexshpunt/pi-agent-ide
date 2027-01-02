import type { CallState } from "#src/codemode/call-state.ts";

/** The part of the MCP server that gives news and diffs to the hooks of its agent. */
export interface AgentHooks {
  /** The background process of the chat gives its news to this address. */
  readonly address: string;
  /** Comes before each script, with the `_meta` of its call. */
  scriptStarts?(metadata: unknown): Promise<void>;
  callChanged(script: string, state: CallState): void;
}

/** What the MCP server tells the hook after a script. */
export interface AfterCall {
  /** What the script changed, for the user. Empty without changes. */
  readonly diff: string;
  /** What happened meanwhile, for the model. Empty without news. */
  readonly news: string;
}

/** The output of the hook. Claude Code and Codex read the same form. */
export function afterCallOutput(hookEventName: string, { diff, news }: AfterCall): string {
  return JSON.stringify({
    // The name of the hook stands in front of the message.
    ...(diff === "" ? {} : { systemMessage: `\n${diff}` }),
    ...(news === "" ? {} : { hookSpecificOutput: { hookEventName, additionalContext: news } }),
  });
}
