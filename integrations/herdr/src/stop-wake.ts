import { createHash } from "node:crypto";
import type { Inspection, Status } from "./timeline.ts";

/**
 * Why a helper's stop notice wakes its parent or reaches it without starting a turn.
 * Quiet reasons: the helper waits for its own wake source or for the user's answer to a form.
 */
export type StopWakeReason =
  | "exited"
  | "wake failure"
  | "error"
  | "shutdown interruption"
  | "question"
  | "reported done"
  | "new error"
  | "pending unknown"
  | "nothing pending"
  | "wake source"
  | "waits for user"
  | "with user";

export interface StopWake {
  wake: boolean;
  reason: StopWakeReason;
}

export interface StopFacts {
  status: Status;
  final: boolean;
  wakeFailure: boolean;
  value: Inspection | undefined;
  /** Key of the error the parent already got in an earlier notice about this helper. */
  reportedError?: string;
  /** The user is chatting in the helper's conversation, so this stop is not the parent's. */
  withUser?: boolean;
}

/** Identify a recorded error without keeping its text in session entries. */
export function errorKey(value: Inspection | undefined): string | undefined {
  const error = value?.inspection.lastError;
  return error ? createHash("sha256").update(error).digest("hex").slice(0, 16) : undefined;
}

/** A question mark that ends a sentence, outside code and links. */
const QUESTION = /[?？](?=[\s)\]"'»*_]|$)/u;

/** True when the helper's latest reply asks something, which only its parent can answer by message. */
export function asksQuestion(reply: string | undefined): boolean {
  if (!reply) return false;
  const prose = reply
    .replace(/```[\s\S]*?```/gu, "")
    .replace(/`[^`\n]*`/gu, "")
    .replace(/\S+:\/\/\S+/gu, "");
  return QUESTION.test(prose);
}

/** A line that opens with `Status: done`, as the final report of a helper does, with or without emphasis. */
const REPORTED_DONE = /^\s*(?:[-#>]+\s*)?status\s*:\s*done\b/imu;

/** True when the helper's latest reply reports its assignment done. */
export function reportsDone(reply: string | undefined): boolean {
  return !!reply && REPORTED_DONE.test(reply.replace(/[*_`]/gu, ""));
}

function latestReply(value: Inspection | undefined): string | undefined {
  const reply = value?.inspection.events.findLast((event) => event.kind === "reply");
  return reply?.kind === "reply" ? reply.text : undefined;
}

/**
 * Decide whether a stop needs the parent now. A quiet stop is still delivered: the parent reads it
 * at its next turn, which the helper's next stop that needs the parent starts at the latest.
 */
export function stopWake({
  status,
  final,
  wakeFailure,
  value,
  reportedError,
  withUser,
}: StopFacts): StopWake {
  if (final || status === "exited") return { wake: true, reason: "exited" };
  if (wakeFailure) return { wake: true, reason: "wake failure" };
  // A turn that belongs to the user never wakes the parent, even on error or a question.
  if (withUser) return { wake: false, reason: "with user" };
  if (status === "waiting") return { wake: false, reason: "waits for user" };
  if (status === "error") return { wake: true, reason: "error" };
  if (status === "interrupted by shutdown") return { wake: true, reason: "shutdown interruption" };
  // Other statuses are not stops; wake rather than hide one.
  if (status !== "idle") return { wake: true, reason: "pending unknown" };
  // A helper that reports done is finished whatever it still has pending, such as a forgotten watcher.
  if (reportsDone(latestReply(value))) return { wake: true, reason: "reported done" };
  if (asksQuestion(latestReply(value))) return { wake: true, reason: "question" };
  const error = errorKey(value);
  if (error && error !== reportedError) return { wake: true, reason: "new error" };
  const pending = value?.inspection.pending;
  if (!pending) return { wake: true, reason: "pending unknown" };
  if (pending.some((item) => item.wakes === true)) return { wake: false, reason: "wake source" };
  return {
    wake: true,
    reason:
      value.inspection.pendingOmitted || pending.some((item) => item.wakes === null)
        ? "pending unknown"
        : "nothing pending",
  };
}
