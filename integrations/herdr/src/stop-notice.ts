import {
  closedHelperGuidance,
  exitedHelperGuidance,
  quietHelperGuidance,
  stoppedHelperGuidance,
  waitingHelperGuidance,
} from "./helper-guidance.ts";
import { nodeLine, type DescendantNode } from "./descendants.ts";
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
  /** Live agents the exited helper owned: nobody follows them now. */
  orphans?: DescendantNode[];
  /** The helper's current working-document path. */
  workingDocument?: string;
}

/** One line naming the working document when the helper has one. */
export function workingDocumentLine(path: string | undefined): string | undefined {
  const trimmed = path?.trim();
  return trimmed ? `Working document: ${trimmed}` : undefined;
}

/** The live descendants an exited helper left behind, and what its owner can do about them. */
export function orphanNote(source: string, orphans: DescendantNode[]): string {
  const terminal = source.slice("herdr:".length);
  return [
    `It left ${orphans.length} live ${orphans.length === 1 ? "agent" : "agents"} without an owner:`,
    ...orphans.map(nodeLine),
    `Read ${source}/subtree. Delete ${source}/subtree closes them all, deepest first; otherwise tame the ones you need (${terminal} is gone, so nobody else follows them).`,
  ].join("\n");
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
  const doc = workingDocumentLine(frame.workingDocument ?? frame.value?.inspection.workingDocument);
  if (frame.failedWake)
    return [doc, `The helper is still asleep and followed. Read ${frame.source} before retrying.`]
      .filter(Boolean)
      .join("\n");
  if (frame.final) {
    const guidance = frame.closed ? closedHelperGuidance : exitedHelperGuidance;
    return [
      doc,
      frame.orphans?.length ? `${guidance}\n${orphanNote(frame.source, frame.orphans)}` : guidance,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const guidance =
    frame.status === "waiting"
      ? waitingHelperGuidance
      : frame.status === "interrupted by shutdown"
        ? "Herdr continues the interrupted turn on recovery; do not send the task again."
        : frame.wake
          ? stoppedHelperGuidance
          : quietHelperGuidance;
  return [doc, guidance].filter(Boolean).join("\n");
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
