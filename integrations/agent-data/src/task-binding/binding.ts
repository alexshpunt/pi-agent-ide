import { normalizeTaskId } from "#agent-data/identifiers.ts";

/** Session entry type that stores which task the session is bound to. */
export const BINDING_ENTRY = "agent-data-task-binding";
/** Custom message type of the restored task context. */
export const CONTEXT_MESSAGE = "agent-data-task-context";

interface BranchEntry {
  readonly type: string;
  readonly customType?: string;
  readonly data?: unknown;
}

/** The task a session branch is bound to: the last binding entry on the branch decides. */
export function restoreBinding(branch: readonly BranchEntry[]): string | undefined {
  for (const entry of branch.toReversed()) {
    if (entry.type !== "custom" || entry.customType !== BINDING_ENTRY) continue;
    const task = (entry.data as { task?: unknown } | undefined)?.task;
    if (typeof task !== "string") return undefined;
    try {
      return normalizeTaskId(task);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
