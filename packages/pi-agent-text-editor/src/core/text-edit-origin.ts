import { AsyncLocalStorage } from "node:async_hooks";
import type { Host } from "agent-ide-host";
import type { TextEditorCore } from "./text-editor-core.ts";

const activeOrigin = new AsyncLocalStorage<{
  readonly toolCallId: string;
  readonly rootToolCallId: string;
}>();
const executionRoots = new WeakMap<TextEditorCore, Map<string, string>>();

/** Retain native execution ancestry, never infer ownership from paths or current activity. */
export function registerTextEditOrigins(host: Host, core: TextEditorCore): void {
  const roots = new Map<string, string>();
  executionRoots.set(core, roots);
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
}

/** Execute an edit or its delayed batch with the original visible tool-call identity. */
export function withTextEditOrigin<T>(core: TextEditorCore, toolCallId: string, work: () => T): T {
  return activeOrigin.run(
    {
      toolCallId,
      rootToolCallId: executionRoots.get(core)?.get(toolCallId) ?? toolCallId,
    },
    work,
  );
}

/** Snapshot this identity before deferring final processing outside its originating call. */
export function currentTextEditOrigin(): string | undefined {
  return activeOrigin.getStore()?.rootToolCallId;
}

export function currentTextEditToolCallId(): string | undefined {
  return activeOrigin.getStore()?.toolCallId;
}
