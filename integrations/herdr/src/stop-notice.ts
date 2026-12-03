import {
  closedHelperGuidance,
  exitedHelperGuidance,
  quietHelperGuidance,
  stoppedHelperGuidance,
  waitingHelperGuidance,
} from "./helper-guidance.ts";
import type { HelperKind } from "./replicate.ts";
import { age, pendingVerdict, type Inspection, type Status } from "./timeline.ts";

/**
 * The text of a helper's stop notice around its timeline. The message tag already names the helper
 * and its terminal, so the head names only its kind and herdr: address.
 */
export interface StopFrame {
  kind: HelperKind | undefined;
  /** The helper's herdr: address. */
  source: string;
  status: Status;
  value: Inspection | undefined;
  /** The helper exited; `reason` says how, and `closed` that someone closed it deliberately. */
  final: boolean;
  reason?: string;
  closed?: boolean;
  /** Herdr could not wake the helper. */
  failedWake?: boolean;
  /** The notice starts a turn of the parent. */
  wake: boolean;
}

export const titleOf = (kind: HelperKind | undefined) =>
  kind === "subagent" ? "Sub-agent" : "Replica";

/** First line of a stop notice: whether pending work will wake the helper, then what happened. */
export function stopHead(frame: StopFrame): string {
  const who = `${titleOf(frame.kind)} in ${frame.source}`;
  if (frame.failedWake) return `${who} could not wake.`;
  if (frame.final) return `${who} ${frame.reason ? `· ${frame.reason}` : "exited"}.`;
  return `${pendingVerdict(frame.value)} · ${who} stopped (${frame.status}).`;
}

/** Last line of a stop notice: what the parent can do now. */
export function stopHint(frame: StopFrame): string {
  if (frame.failedWake)
    return `The helper is still asleep and followed. Read ${frame.source} before retrying.`;
  if (frame.final) return frame.closed ? closedHelperGuidance : exitedHelperGuidance;
  if (frame.status === "waiting") return waitingHelperGuidance;
  return frame.wake ? stoppedHelperGuidance : quietHelperGuidance;
}

/**
 * One line for a helper that stays stopped after its notice: who, how long, and what it waits for.
 * The notice already delivered its timeline, so the reminder repeats none of it.
 */
export function idleReminder(
  kind: HelperKind | undefined,
  source: string,
  status: Status,
  idleMs: number,
  value: Inspection | undefined,
): string {
  return `Idle reminder: ${titleOf(kind)} in ${source} stopped (${status}) for ${age(idleMs)} · ${pendingVerdict(value, true)}`;
}
