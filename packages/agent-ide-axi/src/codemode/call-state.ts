import type { ToolResult } from "agent-ide-host";

import type { NestedCall, NestedCallListener, NestedCallResult } from "./script-host.ts";

/**
 * Everything that is known about a nested call now, for a program in another process that shows it.
 * A later state replaces all earlier ones, so a lost or repeated one does no harm.
 */
export interface CallState {
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly status: "in_progress" | "completed" | "failed" | "cancelled";
  /** The result until now, or the final one. */
  readonly result?: Pick<ToolResult<unknown>, "content" | "details" | "structuredContent">;
  /** ISO 8601. */
  readonly startedAt: string;
  /** Only of a call that ended. */
  readonly durationMs?: number;
}

const ENDED = { ok: "completed", error: "failed", cancelled: "cancelled" } as const;

/** Makes a state of each event of a nested call. */
export function callStates(report: (state: CallState) => void): NestedCallListener {
  const started = new Map<string, number>();

  const stateOf = (call: NestedCall): CallState => ({
    id: call.id,
    name: call.toolName,
    input: call.input,
    status: "in_progress",
    startedAt: new Date(started.get(call.id) ?? Date.now()).toISOString(),
  });

  return {
    started(call) {
      started.set(call.id, Date.now());
      report(stateOf(call));
    },
    updated(call, partial) {
      report({ ...stateOf(call), result: shown(partial) });
    },
    ended(call, { status, result }: NestedCallResult) {
      const state = stateOf(call);
      report({
        ...state,
        status: ENDED[status],
        result: shown(result),
        durationMs: Date.now() - Date.parse(state.startedAt),
      });
      started.delete(call.id);
    },
  };
}

/** The value for the script repeats the details, such as the whole text of a file. */
function shown({ content, details, structuredContent }: ToolResult<unknown>): CallState["result"] {
  return details === undefined && structuredContent !== undefined
    ? { content, details, structuredContent }
    : { content, details };
}
