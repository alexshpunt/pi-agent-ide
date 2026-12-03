const standingAssignment =
  "Keep a helper open and send it new requests only if its assignment explicitly says to stay open and take them, as with a standing project manager.";

export const launchedHelperGuidance = `Use each replica or sub-agent only for the assignment you started it with. Once you check its finished result, close it with delete. Start a new helper for new work. ${standingAssignment}`;

export const claimedHelperGuidance = `Claim a helper with tame for one assignment. Once you check its finished result, release it with tame (action: release), not delete. Use a new helper for new work. ${standingAssignment}`;

export const steerHelperGuidance =
  "Use write to its herdr: address to answer its questions, steer it, or send it back to finish its assignment.";

const finishHelper =
  "Close a helper you launched with delete; release one you claimed with tame (action: release).";

export const stoppedHelperGuidance = `Inspect the delivered timeline. ${steerHelperGuidance} Let it wait only for a concrete reason, such as a pending check for this assignment. If it has finished, check the result, then close it with delete if you launched it or release it with tame (action: release) if you claimed it. Use a new helper for new work. ${standingAssignment}`;

export const quietHelperGuidance =
  "This stop did not wake you: the helper waits for its own pending work, which wakes it. Step in only if the timeline shows a problem; a later stop that needs you wakes you.";

export const closedHelperGuidance =
  "The helper was closed deliberately. Do not restart it automatically.";

export const exitedHelperGuidance = `Inspect the delivered timeline and check any result. ${finishHelper}`;
