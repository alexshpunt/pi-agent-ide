/** Describe only the placement confirmed by the App's launch receipt. */
export function helperPlacement(placement: { space?: string; tab?: string }): string {
  const identifiers = [placement.space, placement.tab].filter(Boolean).join(", ");
  return identifiers
    ? `in its own Herdr space (${identifiers})`
    : "without a tab; the user opens it from the sidebar";
}

const standingAssignment =
  "Keep a helper open and send it new requests only if its assignment explicitly says to stay open and take them, as with a standing project manager.";

/** The line that ends a helper's role preamble and starts its task; a parked bookmark shows the task after it. */
export const ASSIGNMENT_MARKER = "Your assignment:";

/**
 * A standing helper that has nothing open costs a Pi process for nothing, and its idle reminders keep
 * coming. Parking closes it for real and keeps its session, so the next request can reach it again.
 */
export const parkingGuidance =
  "A standing helper with nothing open may be parked with park between requests and restored with restore for the next one; restore brings it back on its own session, followed again.";

export const launchedHelperGuidance = `Use each replica or sub-agent only for the assignment you started it with. Once you check its finished result, close it with delete. Start a new helper for new work. ${standingAssignment} ${parkingGuidance}`;

export const claimedHelperGuidance = `Claim a helper with tame for one assignment. Once you check its finished result, release it with tame (action: release), not delete. Use a new helper for new work. ${standingAssignment}`;

export const steerHelperGuidance =
  "Use write to its herdr: address to answer its questions, steer it, or send it back to finish its assignment.";

// Stop notices carry one short line: the rules above are already in the system prompt,
// and a parent receives many notices, each of which stays in its context.
export const stoppedHelperGuidance =
  "Check its result; answer or steer it only if needed. If its assignment is finished, close or release it.";

export const quietHelperGuidance =
  "Quiet stop: it waits for its own pending work. Step in only if this shows a problem.";

export const waitingHelperGuidance =
  "It waits for the user's answer; writes to it are refused until then. End your turn without a message.";

export const closedHelperGuidance = "It was closed deliberately; do not restart it.";

export const exitedHelperGuidance =
  "Check any result, then close it with delete, or release it with tame if you claimed it.";
