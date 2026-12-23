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

/** agent.inspect {screen: false} of a live terminal whose Pi ended and left it to a shell. */
export const leftShellSummary = (terminal: string) => ({
  ...finishedSummary(terminal),
  exit: undefined,
  state: "live",
  pid: 9000,
});

/**
 * commandTracked of the App's bridge, over its plain command. The App records the request before it
 * sends it, so whatever it then refuses arrives with an unknown outcome and only the App's text. A
 * command the bridge does not know is refused before that and keeps its plain error.
 */
export const trackedCommand =
  (command: (name: string, args: Record<string, unknown>) => Promise<unknown>) =>
  async (name: string, args: Record<string, unknown>) => {
    try {
      return { id: `request-${name}`, revision: "1", result: await command(name, args) };
    } catch (error) {
      const { message } = error as Error;
      if (message === "Unsupported Herdr bridge command") throw error;
      throw Object.assign(new Error(message), {
        code: "HERDR_OUTCOME_UNKNOWN",
        effect: "unknown",
        requestId: `request-${name}`,
      });
    }
  };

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
