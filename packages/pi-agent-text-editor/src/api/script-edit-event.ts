import type { ToolResult } from "agent-ide-host";

import type { MutationDetails } from "./mutation-result.ts";

/** The final state of one `edit` call of a script, after the formatter and the checks. */
export interface ScriptEditEvent {
  readonly parentToolCallId: string;
  readonly toolCallId: string;
  readonly result: ToolResult<MutationDetails>;
}

/** Listeners must compact the result before they keep it in the history. */
export const SCRIPT_EDIT_EVENT = "pi-agent-text-editor:script-edit-finished";
