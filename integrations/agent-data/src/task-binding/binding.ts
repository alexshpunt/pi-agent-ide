import { normalizeTaskId } from "#agent-data/identifiers.ts";

/** Session entry type that stores which task the session is bound to. */
export const BINDING_ENTRY = "agent-data-task-binding";
/** Custom message type of the restored task context. */
export const CONTEXT_MESSAGE = "agent-data-task-context";

interface BranchEntry {
  readonly type: string;
  readonly customType?: string;
  readonly data?: unknown;
  /** ISO 8601 time the entry was written. */
  readonly timestamp?: string;
}

/**
 * The task a session branch is bound to, and when it was bound: the last binding entry on the
 * branch decides.
 */
export function restoreBindingEntry(
  branch: readonly BranchEntry[],
): { task: string; boundAt: number | undefined } | undefined {
  for (const entry of branch.toReversed()) {
    if (entry.type !== "custom" || entry.customType !== BINDING_ENTRY) continue;
    const task = (entry.data as { task?: unknown } | undefined)?.task;
    if (typeof task !== "string") return undefined;
    try {
      const parsed = entry.timestamp === undefined ? Number.NaN : Date.parse(entry.timestamp);
      return { task: normalizeTaskId(task), boundAt: Number.isFinite(parsed) ? parsed : undefined };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The task a session branch is bound to: the last binding entry on the branch decides. */
export function restoreBinding(branch: readonly BranchEntry[]): string | undefined {
  return restoreBindingEntry(branch)?.task;
}
