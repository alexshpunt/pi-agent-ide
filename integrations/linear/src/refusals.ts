import type { ResourceError } from "pi-agent-ide/api/resource";

/**
 * Why a write was refused, until the failed tool result shows it. The shared editor prints only
 * the code and source of a ResourceError, so the sentence is added to that result here.
 */
export function createLinearRefusals() {
  const pending = new Map<string, string>();
  return {
    note(failure: ResourceError, reason: string) {
      pending.set(failure.message, reason);
    },
    /** The reasons of the failures that this result text names. */
    take(text: string): string[] {
      const reasons: string[] = [];
      for (const [failure, reason] of pending) {
        if (!text.includes(failure)) continue;
        pending.delete(failure);
        reasons.push(reason);
      }
      return reasons;
    },
  };
}
export type LinearRefusals = ReturnType<typeof createLinearRefusals>;
