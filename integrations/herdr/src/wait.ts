import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { hiddenNotice } from "./hidden-notice.ts";
import { CoreEvents } from "./core-events.ts";
import { branchState, secondaryState, stringArray } from "./checkpoint-secondary.ts";
import { Type } from "typebox";
import { publishPending } from "./pending.ts";
import { ResourceError } from "pi-agent-ide/api/resource";
import {
  address,
  failure,
  hcTag,
  sameTerminal,
  senderOf,
  type Agent,
  type HerdrService,
} from "./service.ts";
import {
  agentStatusOf,
  exitReason,
  oneLine,
  replyHashOf,
  sleepState,
  statusOf,
  type AgentExit,
  type AgentLifecycle,
  type Inspection,
  type Status,
} from "./timeline.ts";

export const WAIT_MESSAGE = "herdr-agents-wait";
const MAX_AGENTS = 20;
/** Smallest share of the read budget one agent gets, so a long list still shows each latest reply. */
const MIN_AGENT_BUDGET = 500;
const PAUSE_HINT =
  "A stop does not always mean the assignment is finished. Your followed helpers report their next stop automatically.";

export interface WaitTiming {
  pollMs: number;
  sendGraceMs: number;
  maxFailures: number;
}
const defaultTiming: WaitTiming = { pollMs: 2000, sendGraceMs: 30000, maxFailures: 15 };

export interface Target {
  source: string;
  terminal: string;
  listed: string;
}
export type Observation = {
  target: Target;
  value?: Inspection;
  error?: unknown;
  exit?: AgentExit;
  /** What the App still says about an agent that exited. */
  identity?: AgentLifecycle & { pid?: number; session?: string };
};
export interface WaitDetails {
  requestId: string;
  agents: string[];
  status: "waiting" | "stopped" | "failed";
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const whenStopped = (sources: string[]) =>
  sources.length === 1 ? "the agent stops" : "all of them stop";
export const signature = (observations: Observation[]) =>
  JSON.stringify(
    observations.map(({ target, value, exit, identity }) => {
      const confirmed = value?.exit ?? exit;
      if (confirmed)
        return [
          target.terminal,
          "exited",
          value?.pid ?? identity?.pid ?? null,
          value?.session ?? identity?.session ?? null,
          confirmed,
        ];
      return value
        ? [
            target.terminal,
            statusOf(value),
            value.pid,
            value.session,
            replyHashOf(value) ?? "",
            value.inspection.events.length,
            value.inspection.pendingQuestion ?? "",
            value.inspection.lastError ?? "",
            value.inspection.pending ?? null,
            value.inspection.pendingOmitted ?? null,
            ...(sleepState(value)
              ? [
                  value.status ?? null,
                  value.slept_at ?? null,
                  value.wake_error ?? null,
                  ...(typeof value.wake_attempt_id === "string" && value.wake_attempt_id
                    ? [value.wake_attempt_id]
                    : []),
                ]
              : []),
          ]
        : [target.terminal, "gone"];
    }),
  );
export const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
  });

/** Match a herdr: address to exactly one listed agent; a bare terminal matches on any one machine. */
function locate(source: string, terminal: string, agents: Agent[]): string {
  const matches = agents.filter((agent) => sameTerminal(agent.terminal, terminal));
  if (matches.length === 1) return matches[0].terminal;
  if (matches.length > 1)
    throw failure(
      "HERDR_AMBIGUOUS_ADDRESS",
      source,
      `${source} matches ${matches.map((agent) => `herdr:${agent.terminal}`).join(", ")}. Use the full address.`,
    );
  throw failure(
    "HERDR_UNKNOWN_AGENT",
    source,
    `No Pi agent at ${source}. Read herdr: for the current addresses.`,
  );
}

/** Polls Herdr until every target stops, then renders their timelines as one read. */
export class AgentWaiter {
  constructor(
    readonly service: HerdrService,
    private budget: (cwd: string) => Promise<number>,
    readonly timing: WaitTiming = defaultTiming,
  ) {}

  async resolve(sources: string[]): Promise<Target[]> {
    const unique = [...new Set(sources)];
    if (!unique.length || unique.length > MAX_AGENTS)
      throw failure(
        "HERDR_INVALID_TARGETS",
        "herdr:",
        `Supply from 1 to ${MAX_AGENTS} agent addresses.`,
      );
    const parsed = unique.map((source) => {
      const target = source === "herdr:" ? undefined : address(source);
      if (!target || target.history)
        throw failure(
          "HERDR_INVALID_ADDRESS",
          source,
          "Wait for an agent address such as herdr:workstation/t7. Read herdr: for the list.",
        );
      return { source, terminal: target.terminal };
    });
    const agents = await this.service.list();
    return Promise.all(
      parsed.map(async (target) => {
        if (
          !agents.some((agent) => sameTerminal(agent.terminal, target.terminal)) &&
          (await this.service.retainedExit(target.terminal).catch(() => undefined))?.exit
        )
          return { ...target, listed: target.terminal };
        return { ...target, listed: locate(target.source, target.terminal, agents) };
      }),
    );
  }

  /** Wait until every target stops; cwd selects the read-budget setting for the result. */
  async run(targets: Target[], signal: AbortSignal, cwd: string): Promise<string> {
    return (await this.runFrom(targets, signal, cwd)).text;
  }

  /** Like `run`, also naming the agents the report comes from, as a message tag's sender. */
  async runFrom(
    targets: Target[],
    signal: AbortSignal,
    cwd: string,
  ): Promise<{ text: string; from: string }> {
    const { observations } = await this.settle(targets, signal);
    return {
      text: await this.report(observations, cwd),
      from: observations
        .map(({ target, value }) => senderOf(target.listed, value?.name))
        .join(", "),
    };
  }

  /** Wait until every target stops in a state other than `after`, a signature an earlier settle returned. */
  async settle(
    targets: Target[],
    signal: AbortSignal,
    {
      after,
      onStatus,
      repeat,
      same,
      alarm,
      beforePoll,
      accept,
    }: {
      after?: string;
      onStatus?: (terminal: string, status: Status) => void;
      repeat?: (observations: Observation[], signature: string) => boolean;
      same?: (current: string, previous: string) => boolean;
      /** Absolute time of the next reminder check, or undefined when no alarm is armed. */
      alarm?: () => number | undefined;
      beforePoll?: (agents: Agent[]) => Promise<void>;
      accept?: (observations: Observation[]) => boolean;
    } = {},
  ): Promise<{ observations: Observation[]; signature: string; eventDriven: boolean }> {
    let failures = 0;
    let sendDeadline: number | undefined;
    const listed = targets[0]?.listed;
    const core =
      targets.length === 1
        ? await this.service.localCoreTarget(listed).catch(() => undefined)
        : undefined;
    let stream = core ? new CoreEvents(core.endpoint, core.terminal) : undefined;
    const unsubscribe = this.service.onSend((terminal) => {
      if (terminal === targets[0]?.listed) stream?.wake();
    });
    // Confirm a stopped observation with a second read, without a periodic timer.
    let previous: string | undefined;
    try {
      for (;;) {
        signal.throwIfAborted();
        const version = stream?.version;
        let confirm = false;
        try {
          sendDeadline = undefined;
          const observations = await this.observe(targets, onStatus, beforePoll, (deadline) => {
            sendDeadline = deadline;
          });
          failures = 0;
          const current =
            observations && (!accept || accept(observations)) ? signature(observations) : undefined;
          if (
            observations &&
            current &&
            current === previous &&
            (version === undefined || version === stream?.version) &&
            (after === undefined ||
              !(stream?.visible && same ? same(current, after) : current === after) ||
              repeat?.(observations, current))
          )
            return { observations, signature: current, eventDriven: stream?.visible ?? false };
          confirm = !!stream?.visible && !!current && current !== previous;
          previous = current;
        } catch (error) {
          previous = undefined;
          signal.throwIfAborted();
          if (error instanceof ResourceError && error.code === "HERDR_UNAVAILABLE") throw error;
          if (++failures >= this.timing.maxFailures)
            throw failure(
              "HERDR_WAIT_FAILED",
              targets[0].source,
              `Herdr did not answer for ${Math.round((failures * this.timing.pollMs) / 1000)} seconds: ${messageOf(error)}`,
            );
        }
        if (stream && targets[0].listed !== listed) {
          stream.close();
          stream = undefined;
        }
        if (confirm) continue;
        if (stream && version !== undefined) {
          // A pending send cannot be reported until its grace ends; an already due
          // reminder must not spin while that acknowledgement is outstanding.
          const deadline = sendDeadline ?? alarm?.();
          const delay =
            failures || !stream.visible
              ? this.timing.pollMs
              : deadline === undefined
                ? undefined
                : Math.max(0, deadline - Date.now());
          await stream.wait(version, delay, signal);
        } else await sleep(this.timing.pollMs, signal);
      }
    } finally {
      unsubscribe();
      stream?.close();
    }
  }

  /** Returns observations once every target has stopped, or undefined while any still works. */
  private async observe(
    targets: Target[],
    onStatus?: (terminal: string, status: Status) => void,
    beforePoll?: (agents: Agent[]) => Promise<void>,
    onSendPending?: (deadline: number) => void,
  ): Promise<Observation[] | undefined> {
    const agents = await this.service.list();
    await beforePoll?.(agents);
    const listed = new Map(agents.map((agent) => [agent.terminal, agent]));
    let unsettled = false;
    for (const target of targets) {
      const agent = listed.get(target.listed);
      const status = agent ? agentStatusOf(agent) : "exited";
      onStatus?.(target.terminal, status);
      if (status === "working") this.service.acknowledge(target.terminal);
      if (status === "working" || status === "waking") unsettled = true;
    }
    if (unsettled) return undefined;
    const observations = await Promise.all(
      targets.map(async (target): Promise<Observation> => {
        const agent = listed.get(target.listed);
        try {
          return { target, value: await this.service.inspect(target.source) };
        } catch (error) {
          // A live listed agent must answer; a vanished or exited one is reported as exited.
          if (agent && agentStatusOf(agent) !== "exited") throw error;
          const retained = await this.service.retainedExit(target.listed).catch(() => undefined);
          const exit = retained?.exit ?? agent?.exit;
          return { target, error, ...(exit && { exit }), ...(retained && { identity: retained }) };
        }
      }),
    );
    for (const { target, value } of observations) {
      if (!value) continue;
      const status = statusOf(value);
      onStatus?.(target.terminal, status);
      if (status === "working") this.service.acknowledge(target.terminal);
      if (status === "working" || status === "waking") return undefined;
      if (
        status === "idle" ||
        status === "error" ||
        status === "stopped by user" ||
        status === "interrupted" ||
        status === "interrupted by shutdown"
      ) {
        const deadline = this.service.sendPendingUntil(value, this.timing.sendGraceMs);
        if (deadline !== undefined) {
          onSendPending?.(deadline);
          return undefined;
        }
      }
    }
    return observations;
  }

  /** Render stopped observations as one read; `head` replaces the default first line. */
  async report(observations: Observation[], cwd: string): Promise<string> {
    return (await this.prepareReport(observations, cwd))();
  }

  /** Resolve settings now; record the reads only when the caller renders the report. */
  async prepareReport(
    observations: Observation[],
    cwd: string,
    framing?: { head: string; hint: string },
  ): Promise<() => string> {
    const budget = Math.max(
      MIN_AGENT_BUDGET,
      Math.floor((await this.budget(cwd)) / observations.length),
    );
    return () => {
      // One agent's report names it in the head and the message tag, so its section needs no address line.
      const addressed = observations.length > 1;
      const sections = observations.map(
        ({ target, value, error, exit }) =>
          `${addressed ? `${target.source}\n` : ""}${
            value
              ? this.service.render(value, budget)
              : `status: exited\n${exit ? `reason: ${exitReason(exit)}` : `error: ${oneLine(messageOf(error)).slice(0, 300)}`}`
          }`,
      );
      const head =
        framing?.head ??
        (observations.length === 1
          ? `${observations[0].target.source} stopped.`
          : `All ${observations.length} agents stopped.`);
      return [head, ...sections, framing?.hint ?? PAUSE_HINT].join("\n\n");
    };
  }
}

interface ActiveWait {
  controller: AbortController;
  sources: string[];
  release?: () => void;
  startedAt: number;
  targets: Target[];
  persisted?: boolean;
  delivering?: boolean;
}

const WAIT_ENTRY = "herdr-agent-wait";
type SavedWait = { requestId: string; sources: string[]; targets: Target[]; startedAt: number };
export function snapshotWait(ctx: ExtensionContext): { open: SavedWait[]; closed: string[] } {
  const branch = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
  const previous = branchState(ctx, "wait") as { open?: unknown[] } | undefined;
  const open = new Map<string, SavedWait>();
  if (Array.isArray(previous?.open))
    for (const value of previous.open) {
      const saved = value as SavedWait | null;
      if (
        saved &&
        typeof saved.requestId === "string" &&
        Array.isArray(saved.sources) &&
        Array.isArray(saved.targets)
      )
        open.set(saved.requestId, saved);
    }
  const closed = new Set<string>();
  for (const entry of ctx.sessionManager.getEntries()) {
    const saved = secondaryState(entry, "wait") as { closed?: unknown } | undefined;
    for (const id of stringArray(saved?.closed)) closed.add(id);
    if (entry.type === "custom_message" && entry.customType === WAIT_MESSAGE) {
      const details = entry.details as WaitDetails | undefined;
      if (typeof details?.requestId === "string") closed.add(details.requestId);
    }
    if (entry.type !== "custom" || entry.customType !== WAIT_ENTRY) continue;
    const data = entry.data as (SavedWait & { kind: string }) | undefined;
    if (!data || typeof data.requestId !== "string") continue;
    if (data.kind === "closed") closed.add(data.requestId);
    else if (
      data.kind === "open" &&
      branch.has(entry.id) &&
      Array.isArray(data.sources) &&
      Array.isArray(data.targets)
    )
      open.set(data.requestId, data);
  }
  return {
    open: [...open.values()].filter((item) => !closed.has(item.requestId)),
    closed: [...closed],
  };
}

/** Register wait_for_agents with foreground waits that a new message moves to the background. */
export function registerWaitForAgents(pi: ExtensionAPI, waiter: AgentWaiter): void {
  const waits = new Map<string, ActiveWait>();
  const removePendingPublisher = publishPending(pi, () =>
    [...waits.values()]
      .filter((wait) => !wait.release && !wait.delivering)
      .map((wait) => ({
        kind: "agent wait",
        summary: wait.sources.join(", "),
        state: "waiting",
        wakes: true,
        wakeOn: "agents stopping",
        startedAt: wait.startedAt,
      })),
  );
  let context: ExtensionContext | undefined;
  const updateStatus = () => {
    const background = [...waits.values()].filter(
      (wait) => !wait.release && !wait.delivering,
    ).length;
    context?.ui.setStatus(
      "herdr-wait",
      background ? `Waiting for Herdr agents (${background})` : undefined,
    );
  };
  const close = (requestId: string, wait: ActiveWait) => {
    if (wait.persisted) pi.appendEntry(WAIT_ENTRY, { kind: "closed", requestId });
  };
  const cancelAll = (persist: boolean) => {
    for (const [requestId, wait] of waits) {
      if (persist) close(requestId, wait);
      wait.controller.abort(new DOMException("Herdr agent wait cancelled", "AbortError"));
    }
    waits.clear();
    updateStatus();
  };
  const run = (wait: ActiveWait, cwd: string) =>
    waiter.runFrom(wait.targets, wait.controller.signal, cwd).then(
      ({ text, from }) => ({ text, from, failed: false }),
      (error) =>
        wait.controller.signal.aborted
          ? undefined
          : { text: messageOf(error), from: "", failed: true },
    );
  const deliverLater = (requestId: string, wait: ActiveWait, outcome: ReturnType<typeof run>) => {
    if (!wait.persisted) {
      pi.appendEntry(WAIT_ENTRY, {
        kind: "open",
        requestId,
        sources: wait.sources,
        targets: wait.targets,
        startedAt: wait.startedAt,
      });
      wait.persisted = true;
    }
    updateStatus();
    void outcome.then((result) => {
      if (waits.get(requestId) !== wait) return;
      if (!result) {
        waits.delete(requestId);
        updateStatus();
        return;
      }
      wait.delivering = true;
      updateStatus();
      const details: WaitDetails = {
        requestId,
        agents: wait.sources,
        status: result.failed ? "failed" : "stopped",
      };
      pi.sendMessage(
        {
          customType: WAIT_MESSAGE,
          content: result.failed
            ? `wait_for_agents failed for ${wait.sources.join(", ")}: ${result.text}`
            : hcTag(result.from, result.text),
          display: false,
          details,
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    });
  };
  pi.on("message_end", (event) => {
    if (event.message.role !== "custom" || event.message.customType !== WAIT_MESSAGE) return;
    const details = event.message.details as WaitDetails | undefined;
    const wait = details && waits.get(details.requestId);
    if (!details || !wait?.delivering) return;
    // Pi emits message_end before persisting a streamed message. Close only after
    // it appears in the session; reload can otherwise discard a queued result.
    setTimeout(() => {
      if (waits.get(details.requestId) !== wait) return;
      const admitted = context?.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === WAIT_MESSAGE &&
            (entry.details as WaitDetails | undefined)?.requestId === details.requestId,
        );
      if (!admitted) return;
      close(details.requestId, wait);
      waits.delete(details.requestId);
      updateStatus();
    }, 0);
  });
  pi.on("session_start", (event, ctx) => {
    cancelAll(false);
    context = ctx;
    if (event.reason !== "reload") return;
    for (const saved of snapshotWait(ctx).open) {
      const { requestId } = saved;
      const wait: ActiveWait = { ...saved, controller: new AbortController(), persisted: true };
      waits.set(requestId, wait);
      deliverLater(requestId, wait, run(wait, ctx.cwd));
    }
  });
  pi.on("session_tree", (_event, ctx) => {
    context = ctx;
    cancelAll(true);
  });
  pi.on("session_shutdown", (event) => {
    removePendingPublisher();
    cancelAll(event.reason !== "reload");
    context = undefined;
  });
  // A message that arrives during a foreground wait would otherwise sit queued until the agents stop.
  pi.on("input", (event) => {
    if (!event.streamingBehavior) return;
    for (const wait of waits.values()) wait.release?.();
  });
  pi.registerMessageRenderer(WAIT_MESSAGE, hiddenNotice);

  const receipt = (requestId: string, sources: string[], text: string) => ({
    content: [{ type: "text" as const, text }],
    details: { requestId, agents: sources, status: "waiting" } satisfies WaitDetails,
  });
  pi.registerTool({
    name: "wait_for_agents",
    label: "Wait for agents",
    exposure: "deferred",
    executionMode: "parallel",
    namespace: { name: "Herdr", description: "Manage the user’s independent agents in Herdr App" },
    description:
      "Use wait_for_agents to wait until any Herdr agents you depend on stop working, then get each agent's status and latest timeline in one result. Your replicas and sub-agents report each stop automatically.",
    promptSnippet: "Wait until Herdr agents stop working.",
    parameters: Type.Object(
      {
        path: Type.Union(
          [
            Type.String({ minLength: 1 }),
            Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: MAX_AGENTS }),
          ],
          {
            description:
              "Agent address, such as herdr:workstation/t7, or a list of addresses. Read herdr: for the list. The wait ends when every listed agent is idle, waiting for the user, in error or exited.",
          },
        ),
        background: Type.Optional(
          Type.Boolean({
            description:
              "Set true to return at once and receive the result later as a message while you do other work or end your turn. By default the call waits; a new message to you moves it to the background.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    renderCall(args, theme) {
      const paths = Array.isArray(args.path) ? args.path : args.path ? [args.path] : [];
      return new Text(
        `${theme.fg("toolTitle", theme.bold("wait_for_agents"))} ${theme.fg("muted", paths.map((path) => oneLine(path)).join(", "))}${args.background ? theme.fg("muted", " · background") : ""}`,
        0,
        0,
      );
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      context = ctx;
      const sources = [...new Set(Array.isArray(params.path) ? params.path : [params.path])];
      const targets = await waiter.resolve(sources);
      const wait: ActiveWait = {
        controller: new AbortController(),
        sources,
        targets,
        startedAt: Date.now(),
      };
      waits.set(toolCallId, wait);
      const outcome = run(wait, ctx.cwd);
      if (params.background) {
        deliverLater(toolCallId, wait, outcome);
        return receipt(
          toolCallId,
          sources,
          `Waiting for ${sources.join(", ")} in the background. The result arrives as a message when ${whenStopped(sources)}.`,
        );
      }
      const released = new Promise<"released">((resolve) => {
        wait.release = () => resolve("released");
      });
      const abort = () => wait.controller.abort(signal?.reason);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      try {
        const result = await Promise.race([outcome, released]);
        if (result === "released") {
          wait.release = undefined;
          deliverLater(toolCallId, wait, outcome);
          return receipt(
            toolCallId,
            sources,
            `A new message arrived, so the wait for ${sources.join(", ")} continues in the background. Its result arrives as a message when ${whenStopped(sources)}.`,
          );
        }
        waits.delete(toolCallId);
        if (!result)
          throw signal?.reason ?? new DOMException("Herdr agent wait cancelled", "AbortError");
        if (result.failed) throw new Error(result.text);
        return {
          content: [{ type: "text", text: result.text }],
          details: {
            requestId: toolCallId,
            agents: sources,
            status: "stopped",
          } satisfies WaitDetails,
        };
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    },
  });
}
