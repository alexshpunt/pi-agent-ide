/**
 * What the Herdr App answers for a helper whose Pi ended with its terminal, captured from a live
 * App and made neutral. The App keeps the terminal record, but agent.list omits it, it has no Pi
 * identity left, and the requests that need one are refused.
 */
import type { OwnershipReport } from "#herdr/ownership-events.ts";
export const finishedSummary = (terminal: string) => ({
  exit: { kind: "code" as const, code: 1 },
  exited: true,
  identityCurrent: false,
  machine: "local",
  message: null,
  name: "helper",
  pid: null,
  session: null,
  slept_at: null,
  startup: null,
  startupError: null,
  state: "finished",
  status: null,
  terminal,
  wake_attempt_id: null,
  wake_error: null,
});

/** The reply of agent.inspect with its timeline. */
export const finishedInspect = (terminal: string) => ({
  ...finishedSummary(terminal),
  inspection: {
    busy: false,
    events: [],
    failed: false,
    omitted: { calls: 0, reasoning: 0 },
  },
  source: "exit",
});

/** agent.descendants of the finished helper itself. */
export const descendantsRefusal = (terminal: string) =>
  `Cannot inspect ${terminal}: terminal not found`;

/** agent.ownership with the identity the helper had while it ran. */
export const staleOwnership = "The target Pi changed; inspect it again before changing ownership";

/** agent.remove of a terminal that no longer has a Pi identity. */
export const removeRefusal =
  "No current Pi identity in this terminal. Inspect it before acting.";

/**
 * agent.ownership.report about a finished terminal whose Pi label is gone: the App has no Pi there to
 * compare with, so it admits only a notice that names none, at the launch revision.
 */
export const admitFinished = ({ target, revision }: OwnershipReport) => ({
  state:
    target.session === null && target.pid == null && revision === 0
      ? ("persisted" as const)
      : ("refused" as const),
});
