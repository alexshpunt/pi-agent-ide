/**
 * What the Herdr App answers for a helper whose Pi ended with its terminal, captured from a live
 * App and made neutral. The App keeps the terminal record, but agent.list omits it, it has no Pi
 * identity left, and the requests that need one are refused.
 */
import {
  registerOwnershipEvents,
  type OwnershipReceiver,
  type OwnershipReport,
} from "#herdr/ownership-events.ts";

/**
 * A notice as the owner's session holds it, saved by the extension's own receiver: the report's
 * details and, beside them, who it was for and whose exit it told of. The App passes on the reported
 * target with `pid: null` when it names no Pi.
 */
export const savedNotice = (
  { id, target, revision, report }: OwnershipReport,
  session: string,
) => {
  let start: ((event: unknown, ctx: unknown) => void) | undefined;
  let ready: ((event: unknown) => void) | undefined;
  let saved: { customType: string; details: unknown } | undefined;
  let receiver: OwnershipReceiver | undefined;
  registerOwnershipEvents(
    {
      on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
        if (name === "session_start") start = handler;
      },
      events: {
        on: (_: string, listener: (event: unknown) => void) => (ready = listener),
        emit: () => {},
      },
      sendMessage: (message: { customType: string; details: unknown }) => (saved = message),
    } as never,
    { change: () => true, baseline: () => undefined, observed: () => {} },
  );
  start?.(undefined, {
    mode: "rpc",
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => session,
      getSessionFile: () => undefined,
      getEntries: () => [],
    },
  });
  ready?.({ provide: (value: OwnershipReceiver) => (receiver = value) });
  receiver?.receive({
    version: 1,
    kind: "report",
    id,
    recipient: { terminal: "t1", session },
    target: { ...target, pid: target.pid ?? null },
    revision,
    report,
  });
  if (!saved) throw new Error("the receiver saved no notice");
  return {
    type: "custom_message",
    customType: saved.customType,
    details: JSON.parse(JSON.stringify(saved.details)) as Record<string, unknown>,
  };
};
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
 * command the bridge does not know is refused before that and keeps its plain error, and an error
 * that already carries the bridge's own code passes as it is.
 */
export const trackedCommand = (
  command: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  failed?: (requestId: string, operation: string) => void,
) => {
  let sent = 0;
  return async (name: string, args: Record<string, unknown>) => {
    const requestId = `request-${++sent}-${name}`;
    try {
      return { id: requestId, revision: "1", result: await command(name, args) };
    } catch (error) {
      const { message } = error as Error;
      if (message === "Unsupported Herdr bridge command") throw error;
      if ((error as { code?: unknown }).code) throw error;
      failed?.(requestId, name);
      throw Object.assign(new Error(message), {
        code: "HERDR_OUTCOME_UNKNOWN",
        effect: "unknown",
        requestId,
      });
    }
  };
};

/**
 * commandTracked with the recovery journal behind it. A failed request stays recorded, and the App
 * reports it later as an interrupted one, until it is acknowledged.
 */
export const trackedBridge = (
  command: (name: string, args: Record<string, unknown>) => Promise<unknown>,
) => {
  type Failed = { id: string; revision: string; operation: string; session: string; state: string };
  const records = new Map<string, Failed>();
  return {
    version: 1,
    command,
    commandTracked: trackedCommand(command, (id, operation) =>
      records.set(id, {
        id,
        revision: `revision-of-${id}`,
        operation,
        session: "owner",
        state: "unknown",
      }),
    ),
    recovery: {
      list: async () => [...records.values()],
      ack: async ({ items }: { items: { id: string; revision: string }[] }) => {
        for (const item of items)
          if (records.get(item.id)?.revision === item.revision) records.delete(item.id);
      },
    },
    /** The requests the App would still report, by operation. */
    unsettled: () => [...records.values()].map((record) => record.operation),
  };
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
