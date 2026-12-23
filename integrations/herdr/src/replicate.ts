import { createHash, randomUUID } from "node:crypto";
import { setImmediate, setTimeout, clearTimeout } from "node:timers";
import { rm } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { hiddenNotice } from "./hidden-notice.ts";
import { CoreEvents } from "./core-events.ts";
import { Type } from "typebox";
import { enterStatus, helperPendingItem, publishPending } from "./pending.ts";
import {
  ASSIGNMENT_MARKER,
  claimedHelperGuidance,
  helperPlacement,
  launchedHelperGuidance,
  steerHelperGuidance,
} from "./helper-guidance.ts";
import { blockers, type DescendantNode } from "./descendants.ts";
import { idleReminder, stopHead, stopHint, titleOf, type StopFrame } from "./stop-notice.ts";
import { errorKey, stopWake } from "./stop-wake.ts";
import { ResourceError } from "pi-agent-ide/api/resource";
import {
  address,
  failure,
  hcTag,
  sameTerminal,
  senderOf,
  type Agent,
  type ParkTarget,
  type RecoveryReceipt,
} from "./service.ts";
import { writeReplicaSession, type ForkEntry, type ForkMessage } from "./fork.ts";
import {
  agentStatusOf,
  exitReason,
  finishedWithoutPi,
  intentionallyClosed,
  oneLine,
  pendingVerdict,
  sleepDetails,
  statusOf,
  type AgentExit,
  type Inspection,
  type Status,
} from "./timeline.ts";
import { signature, sleep, type AgentWaiter, type Target } from "./wait.ts";

import {
  record,
  registerOwnershipEvents,
  STOP_MESSAGE,
  TRANSFER_ENTRY,
  TRANSFER_MESSAGE,
  watchChangeOf,
  type OwnershipEpoch,
  type OwnershipReport,
  type WatchChange,
} from "./ownership-events.ts";
export const REPLICA_MESSAGE = STOP_MESSAGE;
export const REPLICA_CLOSED = "herdr-replica-closed";
export const HELPER_TAMED = "herdr-helper-tamed";
export const HELPER_IDENTITY = "herdr-helper-identity";
export const HELPER_ACTIVE = "herdr-helper-active";
export const HELPER_WAKE_RESET = "herdr-helper-wake-reset";
export const HELPER_WORKING_DOCUMENT = "herdr-helper-working-document";
export const HELPER_STOP_BASELINE = "herdr-helper-stop-baseline";
export const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
/** How long a new replica may take to start answering before the original hears that it did not start. */
const STARTUP_MS = 180_000;

/** A replica copies its caller's conversation; a sub-agent starts fresh. The caller follows both the same way. */
export type HelperKind = "replica" | "subagent";
export interface ReplicaDetails {
  terminal: string;
  name: string;
  owner: string;
  since: number;
  kind?: HelperKind;
  session?: string;
  space?: string;
  tab?: string;
  workingDocument?: string;
  herdrReceipts?: RecoveryReceipt[];
}
export interface ReplicaMessageDetails {
  terminal: string;
  name: string;
  owner: string;
  kind?: HelperKind;
  currentTerminal?: string;
  signature?: string;
  status: Status | "failed";
  exit?: AgentExit;
  wakeFailure?: string;
  final: boolean;
  idleSince?: number;
  reminded?: boolean;
  /** Delivered without starting a turn of the owner, because the stop needs nothing from it now. */
  quiet?: boolean;
  /** Key of the helper's recorded error at this stop, so a later stop can tell whether it is new. */
  error?: string;
  reason?: "startup-timeout";
}
/** `since` is when the agent was started; `after` is the signature of the last state the caller was told about. */
export interface ReplicaCheckpointState {
  owner: string;
  replicas: Replica[];
  finished: string[];
  earlyIdentities: Array<
    [string, { data: NonNullable<ReturnType<typeof savedIdentity>>; timestamp: number }]
  >;
  parked: Array<{ terminal: string; bookmark: string; name: string }>;
  unparked: string[];
  transfers: WatchChange[];
}

export interface Replica {
  terminal: string;
  name: string;
  kind?: HelperKind;
  since?: number;
  after?: string;
  transferBaseline?: string;
  wakeFailure?: string;
  idleSince?: number;
  reminded?: boolean;
  reportedError?: string;
  restored: boolean;
  /** The saved receipts hold its exit notice: nothing is pending until it is active again. */
  exitReported?: boolean;
  root?: string;
  active?: string;
  ownerTerminal?: string;
  identity?: { pid?: number; session: string };
  revision?: number;
  workingDocument?: string;
}
/**
 * The tools whose results start a followed agent. `restore` starts the kind of helper that was parked,
 * so its result names the kind.
 */
const LAUNCH_TOOLS = new Map<unknown, HelperKind | "from-result">([
  ["replicate", "replica"],
  ["subagent", "subagent"],
  ["restore", "from-result"],
]);

function launchKind(toolName: unknown, details: Record<string, unknown>): HelperKind | undefined {
  const kind = LAUNCH_TOOLS.get(toolName);
  if (kind !== "from-result") return kind;
  return details.kind === "replica" || details.kind === "subagent" ? details.kind : undefined;
}

/** True once the replica has done anything since it was copied; before that it shows the original's inherited timeline. */
function begun(value: Inspection, since: number): boolean {
  return (
    statusOf(value) !== "idle" ||
    value.inspection.events.some((event) => Date.parse(event.at) > since)
  );
}

const WAKE_ATTEMPT_PREFIX = "wake-attempt:";

function wakeFailureOf(value: Inspection | undefined): string | undefined {
  if (value?.state !== "asleep" || typeof value.wake_error !== "string" || !value.wake_error.trim())
    return undefined;
  if (typeof value.wake_attempt_id === "string" && value.wake_attempt_id)
    return WAKE_ATTEMPT_PREFIX + value.wake_attempt_id;
  // Older App/Core versions identify a failure only by sleep episode and reason.
  return JSON.stringify([value.slept_at ?? null, value.wake_error]);
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** PID alone is not a new stop when a Pi resumes the same session. */
function sameStopAfterRestart(previous: string | undefined, current: string): boolean {
  if (!previous || previous === current) return false;
  try {
    const a: unknown = JSON.parse(previous),
      b: unknown = JSON.parse(current);
    if (
      !Array.isArray(a) ||
      !Array.isArray(b) ||
      a.length !== 1 ||
      b.length !== 1 ||
      !Array.isArray(a[0]) ||
      !Array.isArray(b[0])
    )
      return false;
    (a[0] as unknown[])[2] = (b[0] as unknown[])[2];
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Pending-work snapshots can change without another stop. */
function sameStop(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    const left: unknown = JSON.parse(a);
    const right: unknown = JSON.parse(b);
    if (
      !Array.isArray(left) ||
      !Array.isArray(right) ||
      left.length !== 1 ||
      right.length !== 1 ||
      !Array.isArray(left[0]) ||
      !Array.isArray(right[0]) ||
      left[0].length < 10 ||
      right[0].length < 10
    )
      return false;
    left[0][8] = right[0][8] = null;
    left[0][9] = right[0][9] = null;
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

/** A stop follows the helper across watch keys; its payload still identifies the same observation. */
function stopDigest(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const observations: unknown = JSON.parse(value);
    if (!Array.isArray(observations) || observations.length !== 1) return undefined;
    const stop: unknown = observations[0];
    if (!Array.isArray(stop) || stop.length < 2) return undefined;
    const [, status, , ...facts] = stop as unknown[];
    // The address and PID are not facts about that stop and may change at reattachment.
    return createHash("sha256")
      .update(JSON.stringify([status, ...facts]))
      .digest("hex");
  } catch {
    return undefined;
  }
}

function sameEpochTarget(a: OwnershipEpoch["target"], b: OwnershipEpoch["target"]): boolean {
  return a.root === b.root && a.session === b.session;
}

function transferredReplica(event: WatchChange & { kind: "gain" }): Replica {
  const { target } = event;
  return {
    terminal: target.terminal,
    active: target.terminal,
    root: target.root,
    identity: {
      session: target.session,
      ...(typeof target.pid === "number" && { pid: target.pid }),
    },
    revision: event.revision,
    ownerTerminal: event.recipient.terminal,
    name: target.name,
    kind: "subagent",
    restored: true,
    transferBaseline: target.baseline,
  };
}

function replicaEpoch(replica: Replica): OwnershipEpoch | undefined {
  if (!replica.identity || replica.revision === undefined) return undefined;
  return {
    target: {
      terminal: replica.active ?? replica.terminal,
      root: replica.root ?? replica.terminal,
      ...replica.identity,
    },
    revision: replica.revision,
  };
}

function listedIdentity(agent: Agent): Identity | undefined {
  const { pid, session } = agent;
  if (
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    typeof session === "string" &&
    session
  )
    return { pid, session };
}

function legacyKey(keys: Iterable<string>, terminal: string): string | undefined {
  const matching = [...keys].filter((key) => sameTerminal(key, terminal));
  return matching.length === 1 ? matching[0] : undefined;
}

function savedReplica(
  replicas: Map<string, Replica>,
  terminal: string,
  exact = false,
): Replica | undefined {
  const match = replicas.get(terminal);
  if (match || exact) return match;
  const legacy = [...replicas.values()].filter(
    (item) => !item.ownerTerminal && sameTerminal(item.terminal, terminal),
  );
  return legacy.length === 1 ? legacy[0] : undefined;
}

function replicaCheckpoint(value: unknown, owner: string): value is ReplicaCheckpointState {
  const state = record(value);
  return (
    !!state &&
    state.owner === owner &&
    Array.isArray(state.replicas) &&
    state.replicas.every((item: unknown) => typeof record(item)?.terminal === "string") &&
    Array.isArray(state.finished) &&
    state.finished.every((item: unknown) => typeof item === "string") &&
    Array.isArray(state.earlyIdentities) &&
    state.earlyIdentities.every(
      (item: unknown) => Array.isArray(item) && typeof item[0] === "string" && !!record(item[1]),
    ) &&
    Array.isArray(state.parked) &&
    state.parked.every(
      (item: unknown) =>
        typeof record(item)?.terminal === "string" &&
        typeof record(item)?.bookmark === "string" &&
        typeof record(item)?.name === "string",
    ) &&
    Array.isArray(state.unparked) &&
    state.unparked.every((item: unknown) => typeof item === "string") &&
    Array.isArray(state.transfers) &&
    state.transfers.every((item: unknown) => !!watchChangeOf(item))
  );
}

function savedIdentity(value: unknown, owner: string) {
  const data = record(value);
  if (
    data?.owner !== owner ||
    typeof data.terminal !== "string" ||
    typeof data.pid !== "number" ||
    typeof data.session !== "string" ||
    typeof data.revision !== "number"
  )
    return undefined;
  return {
    terminal: data.terminal,
    pid: data.pid,
    session: data.session,
    revision: data.revision,
    root: data.root,
    active: typeof data.active === "string" ? data.active : undefined,
    exact: data.exact === true,
  };
}

function applySavedIdentity(replica: Replica, data: NonNullable<ReturnType<typeof savedIdentity>>) {
  if (
    replica.ownerTerminal &&
    (replica.identity?.session !== data.session ||
      replica.revision !== data.revision ||
      replica.root !== (data.root ?? data.terminal))
  )
    return;
  replica.identity = { pid: data.pid, session: data.session };
  replica.revision = data.revision;
  if (typeof data.root === "string") replica.root = data.root;
  if (data.active !== undefined) replica.active = data.active;
  else if (data.exact) replica.active = data.terminal;
}

function savedEpochMatches(replica: Replica, data: Record<string, unknown> | undefined): boolean {
  const known = replicaEpoch(replica);
  const target = record(data?.target);
  return (
    !!known &&
    !!target &&
    known.revision === data?.revision &&
    known.target.root === target.root &&
    known.target.session === target.session
  );
}

/**
 * The notice about a finished terminal names no Pi (noticeTarget), so no identity can match it: its
 * address and revision say whose exit it told of.
 */
function savedExitMatches(
  replica: Replica,
  status: unknown,
  data: Record<string, unknown>,
): boolean {
  const known = replicaEpoch(replica);
  const target = record(data.target);
  return (
    status === "exited" &&
    !!known &&
    target?.session === null &&
    known.revision === data.revision &&
    known.target.terminal === target.terminal &&
    known.target.root === target.root
  );
}

function beforeTransfer(
  epoch: OwnershipEpoch | undefined,
  key: string,
  event: WatchChange,
): boolean {
  return epoch
    ? sameEpochTarget(epoch.target, event.target) && epoch.revision < event.revision
    : !event.superseded && key === event.target.terminal;
}

/** Tell the replica who it is and how it works before its assignment. */
export function replicaAssignment(name: string, task: string): string {
  return [
    `You are a replica: a copy of the original agent, started with replicate as "${name}". Up to this message your conversation is a copy of the original's. The original continues its own work and receives your timeline each time you stop.`,
    "",
    "Rules for a replica:",
    "- Complete only the assignment below. Do not continue the original's other work.",
    "- You work in the original's directory, and the original and other replicas may change other parts of it at the same time. Change only the files your assignment covers. Do not fix, revert or reformat changes outside them. When a check fails because of code outside your assignment, report it instead of fixing it.",
    "- Do not commit or change Git state: no commit, stash, checkout, restore or reset. The original commits the combined result; this overrides any instruction to commit.",
    "- Do not ask the user. When you need a decision, end your turn with the question; the original answers with a message.",
    "- When you finish, stop with a final message: what you did, the files you changed, and what is left or failed. Stay open and take new requests only if the assignment explicitly says to do so.",
    "",
    ASSIGNMENT_MARKER,
    task,
  ].join("\n");
}

type Ownership = { owner: { terminal: string; session: string } | null; revision: number };
type Identity = { pid: number; session: string };

/**
 * How a notice names a helper that ended. The App compares a named Pi with the label its terminal
 * kept, so for a finished terminal that lost the label it admits only a notice that names no Pi.
 */
function noticeTarget(
  target: OwnershipReport["target"],
  ended: { state?: string; session?: string | null } | undefined,
): OwnershipReport["target"] {
  return finishedWithoutPi(ended)
    ? { terminal: target.terminal, root: target.root, session: null }
    : target;
}

async function ownership(
  service: AgentWaiter["service"],
  terminal: string,
  action: "read" | "claim" | "release",
  expected: Replica["identity"],
  revision?: number,
): Promise<Ownership> {
  const value: unknown = await service.command(
    "agent.ownership",
    {
      action,
      terminal,
      ...(expected === undefined ? {} : { expected }),
      ...(revision === undefined ? {} : { revision }),
    },
    `herdr:${terminal}`,
  );
  const result = record(value);
  const holder = result?.owner === null ? null : record(result?.owner);
  if (
    !result ||
    typeof result.revision !== "number" ||
    !Number.isSafeInteger(result.revision) ||
    result.revision < 0 ||
    (holder !== null &&
      (!holder || typeof holder.session !== "string" || typeof holder.terminal !== "string"))
  )
    throw new Error("Invalid helper ownership result");
  return result as Ownership;
}
/** Follows each replica of the current session and reports every new stop to it as a message. */
export class ReplicaWatcher {
  /** Followed agents by terminal: the watch to abort and what kind of agent it is. */
  private readonly follows = new Map<
    string,
    {
      controller: AbortController;
      kind: HelperKind;
      owner: string;
      name: string;
      startedAt: number;
      status: string;
      /** When `status` last changed; the pending list shows this age, not the launch age. */
      statusSince: number;
      wakes: boolean | null;
      epoch?: OwnershipEpoch;
      baseline?: string;
      transferred: boolean;
      exitReported?: boolean;
    }
  >();
  private readonly followed = new Set<string>();
  private context: ExtensionContext | undefined;
  private readonly removePendingPublisher: () => void;
  private readonly removeRecoveryProvider: () => void;
  constructor(
    private pi: ExtensionAPI,
    private waiter: AgentWaiter,
    private owner: () => string,
    private limits: { startupMs: number; restoreMs?: number } = { startupMs: STARTUP_MS },
    private reminderMs: (cwd: string) => Promise<number> = async () => 300_000,
  ) {
    this.removeRecoveryProvider = pi.events.on("agent-ide:recovery-providers", (event: unknown) => {
      const provide = record(event)?.provide;
      if (typeof provide === "function") {
        const add = provide as (provider: {
          id: string;
          list(sessionId: string | undefined): Promise<string[]>;
        }) => void;
        add({ id: "herdr", list: (sessionId) => this.recoveryItems(sessionId) });
      }
    });
    this.removePendingPublisher = publishPending(pi, () =>
      [...this.follows.entries()]
        .filter(([, follow]) => !follow.exitReported)
        .map(([terminal, follow]) =>
          helperPendingItem(follow, `herdr:${this.service.watchedTerminal(terminal)}`),
        ),
    );
  }

  dispose(): void {
    this.removePendingPublisher();
    this.removeRecoveryProvider();
    this.stopAll();
  }

  /** Snapshot followed helpers only after checking their current ownership and identity. */
  async recoveryItems(sessionId: string | undefined): Promise<string[]> {
    const owner = this.owner();
    if (!sessionId || owner !== sessionId) return [];
    const items = await Promise.all(
      [...this.follows.entries()].map(async ([terminal, follow]) => {
        let cancelTimer = () => {};
        try {
          const inspect = async () => {
            const physical = this.service.watchedTerminal(terminal);
            const value = await this.service.inspect(`herdr:${physical}`);
            if (statusOf(value) === "exited") return undefined;
            const current = await ownership(this.service, physical, "read", {
              pid: value.pid,
              session: value.session,
            });
            if (
              current.owner?.session !== owner ||
              owner !== this.owner() ||
              this.follows.get(terminal) !== follow ||
              follow.controller.signal.aborted
            )
              return undefined;
            return `${titleOf(follow.kind)} ${oneLine(follow.name)} · herdr:${physical} · ${statusOf(value)} · ${sleepDetails(value) ?? pendingVerdict(value, true)}`;
          };
          return await Promise.race([
            inspect(),
            new Promise<string>((resolve) => {
              const timer = setTimeout(
                () =>
                  resolve(
                    "Owned agent status unavailable (inspection or ownership check timed out). Read herdr: to find your agents.",
                  ),
                10000,
              );
              cancelTimer = () => clearTimeout(timer);
            }),
          ]);
        } catch (error) {
          // An exited helper owes nothing, so the recovered list omits it.
          if (error instanceof ResourceError && error.code === "HERDR_AGENT_EXITED")
            return undefined;
          return "Owned agent status unavailable (inspection or ownership check failed). Read herdr: to find your agents.";
        } finally {
          cancelTimer();
        }
      }),
    );
    if (owner !== this.owner()) return [];
    return [...new Set(items.filter((item): item is string => item !== undefined))];
  }

  get count(): number {
    return this.follows.size;
  }
  get service() {
    return this.waiter.service;
  }

  /** Install a committed watch before accepting its notice, without making an App call. */
  applyTransfer(event: WatchChange): boolean {
    const ctx = this.context;
    if (!ctx || event.recipient.session !== this.owner()) return false;
    const changes = [...this.transferChanges(event.recipient.session)].filter((change) =>
      sameEpochTarget(change.target, event.target),
    );
    if (changes.some((change) => change.revision > event.revision)) return event.kind === "loss";
    if (changes.some((change) => change.id === event.id)) return true;

    this.pi.appendEntry(TRANSFER_ENTRY, event);
    for (const [key, follow] of this.follows) {
      if (beforeTransfer(follow.epoch, key, event)) this.stopFollow(key, follow);
    }
    if (event.kind === "gain") this.follow(transferredReplica(event), ctx.cwd, true);
    return true;
  }

  private *transferChanges(owner: string): Iterable<WatchChange> {
    if (!this.context) return;
    for (const change of this.replay(this.context).transfers)
      if (change.recipient.session === owner) yield change;
  }

  /** A delayed tool reply can outlive both a subsequent gain and its watch. */
  private transferSupersedes(owner: string, operation: OwnershipEpoch): boolean {
    for (const change of this.transferChanges(owner)) {
      if (
        change.revision >= operation.revision &&
        change.target.session === operation.target.session &&
        (change.target.root === operation.target.root ||
          change.target.terminal === operation.target.terminal)
      )
        return true;
    }
    return false;
  }

  transferBaseline(epoch: OwnershipEpoch): string | undefined {
    return [...this.follows.values()].find(
      (follow) => follow.epoch && this.matchesEpoch(follow.epoch, epoch),
    )?.baseline;
  }

  recordAdmittedStop(epoch: Pick<OwnershipReport, "target" | "revision">, signature: string): void {
    if (epoch.target.session === null) return;
    const exact = {
      revision: epoch.revision,
      target: { ...epoch.target, session: epoch.target.session },
    };
    const observed = stopDigest(signature);
    for (const follow of this.follows.values()) {
      if (follow.epoch && this.matchesEpoch(follow.epoch, exact)) follow.baseline = observed;
    }
  }

  private matchesEpoch(a: OwnershipEpoch, b: OwnershipEpoch): boolean {
    return (
      a.revision === b.revision &&
      a.target.terminal === b.target.terminal &&
      sameEpochTarget(a.target, b.target)
    );
  }

  /** Session start: forget other sessions' replicas and follow this session's open ones again. */
  restore(ctx: ExtensionContext): void {
    this.stopAll();
    this.followed.clear();
    this.reconcile(ctx);
  }

  /** Reconstruct persisted state without contacting the service or starting watches. */
  snapshot(ctx: ExtensionContext): ReplicaCheckpointState {
    return this.replay(ctx);
  }

  /** Follow persisted recoveries without restarting watches that are already running. */
  reconcile(ctx: ExtensionContext): void {
    this.context = ctx;
    const state = this.replay(ctx);
    for (const parked of state.parked)
      this.service.markParked(parked.terminal, { bookmark: parked.bookmark, name: parked.name });
    for (const bookmark of state.unparked) this.service.unmarkParked(bookmark);
    for (const replica of state.replicas)
      if (!this.followed.has(replica.terminal)) this.follow(replica, ctx.cwd);
  }

  private replay(ctx: ExtensionContext): ReplicaCheckpointState {
    const owner = this.owner();
    const replicas = new Map<string, Replica>();
    const finished = new Set<string>();
    const earlyIdentities = new Map<
      string,
      { data: NonNullable<ReturnType<typeof savedIdentity>>; timestamp: number }
    >();
    const parkedItems = new Map<string, { terminal: string; bookmark: string; name: string }>();
    const unparked = new Set<string>();
    const transfers = new Map<string, WatchChange>();
    const branch = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
    for (const source of ctx.sessionManager.getEntries()) {
      if (
        branch.has(source.id) &&
        source.type === "custom" &&
        source.customType === "pi-compact:checkpoint"
      ) {
        const checkpoint = record(source.data);
        const state = record(checkpoint?.state)?.replica;
        if (
          checkpoint?.owner === "herdr" &&
          checkpoint.version === 1 &&
          replicaCheckpoint(state, owner)
        ) {
          const saved = state;
          replicas.clear();
          for (const replica of saved.replicas) replicas.set(replica.terminal, { ...replica });
          finished.clear();
          for (const terminal of saved.finished) finished.add(terminal);
          earlyIdentities.clear();
          for (const [terminal, identity] of saved.earlyIdentities)
            earlyIdentities.set(terminal, identity);
          parkedItems.clear();
          for (const item of saved.parked) parkedItems.set(item.bookmark, item);
          unparked.clear();
          for (const bookmark of saved.unparked) unparked.add(bookmark);
          transfers.clear();
          for (const change of saved.transfers) transfers.set(change.id, change);
        }
        continue;
      }
      // App ownership is session-wide, even when Pi navigates to another branch.
      if (source.type === "custom" && source.customType === TRANSFER_ENTRY) {
        const change = watchChangeOf(source.data);
        if (!change || change.recipient.session !== owner) continue;
        transfers.set(change.id, change);
        for (const [key, replica] of replicas) {
          if (beforeTransfer(replicaEpoch(replica), key, change)) replicas.delete(key);
        }
        if (change.kind === "gain") {
          const existing = replicas.get(change.target.terminal);
          if (
            !existing ||
            !existing.identity ||
            existing.identity.session !== change.target.session ||
            beforeTransfer(replicaEpoch(existing), existing.terminal, change)
          )
            replicas.set(change.target.terminal, transferredReplica(change));
        }
        continue;
      }
      const onBranch = branch.has(source.id);
      const entry = record(source);
      const message = record(entry?.message);
      const details = record(entry?.details ?? message?.details);
      if (
        onBranch &&
        entry?.type === "message" &&
        message?.role === "toolResult" &&
        LAUNCH_TOOLS.has(message.toolName) &&
        !message.isError &&
        details?.owner === owner &&
        typeof details.terminal === "string"
      ) {
        const replica: Replica = {
          terminal: details.terminal,
          name: String(details.name),
          kind: launchKind(message.toolName, details),
          restored: true,
          ...(typeof details.since === "number" ? { since: details.since } : {}),
          ...(typeof details.workingDocument === "string" &&
            details.workingDocument.trim() && { workingDocument: details.workingDocument.trim() }),
        };
        const early = earlyIdentities.get(replica.terminal);
        earlyIdentities.delete(replica.terminal);
        if (
          early &&
          replica.since !== undefined &&
          early.timestamp >= replica.since &&
          (typeof details.session !== "string" || early.data.session === details.session)
        )
          applySavedIdentity(replica, early.data);
        replicas.set(replica.terminal, replica);
        // A restored helper runs under a new address; the old one is not parked any more.
        if (message.toolName === "restore" && typeof details.bookmark === "string") {
          parkedItems.delete(details.bookmark);
          unparked.add(details.bookmark);
        }
      } else if (
        onBranch &&
        entry?.type === "custom_message" &&
        entry.customType === "herdr-recovery" &&
        Array.isArray(details?.helpers)
      ) {
        for (const value of details.helpers) {
          const helper = record(value);
          if (
            helper?.owner !== owner ||
            typeof helper.terminal !== "string" ||
            !helper.terminal ||
            (helper.kind !== "replica" && helper.kind !== "subagent")
          )
            continue;
          if (!replicas.has(helper.terminal) && !finished.has(helper.terminal))
            replicas.set(helper.terminal, {
              terminal: helper.terminal,
              name: typeof helper.name === "string" ? helper.name : helper.terminal,
              kind: helper.kind,
              restored: true,
            });
        }
      } else if (
        entry?.type === "custom_message" &&
        entry.customType === REPLICA_MESSAGE &&
        details?.owner === owner &&
        typeof details.terminal === "string"
      ) {
        const replica = replicas.get(details.terminal);
        const exit = record(details.exit);
        const epoch = record(details.ownershipEpoch);
        // The transfer follows the whole Pi session. Its matching report must
        // remain a checkpoint even when the displayed branch omits the message.
        if (!onBranch && !(replica?.ownerTerminal && epoch)) continue;
        if (epoch && replica) {
          const unpublished =
            !replica.identity && epoch.revision === 0 && record(epoch.target)?.session === null;
          if (
            !unpublished &&
            !savedEpochMatches(replica, epoch) &&
            !savedExitMatches(replica, details.status, epoch)
          )
            continue;
        }
        if (!epoch && replica?.ownerTerminal) continue;
        if (
          details.final &&
          (details.status !== "exited" || exit?.kind === "user" || exit?.kind === "agent")
        ) {
          replicas.delete(details.terminal);
          finished.add(details.terminal);
        } else if (replica && typeof details.wakeFailure === "string") {
          replica.wakeFailure = details.wakeFailure;
        } else if (replica) {
          replica.after = typeof details.signature === "string" ? details.signature : undefined;
          replica.exitReported = details.status === "exited";
          replica.transferBaseline = undefined;
          replica.idleSince = typeof details.idleSince === "number" ? details.idleSince : undefined;
          replica.reminded = details.reminded === true;
          replica.reportedError = typeof details.error === "string" ? details.error : undefined;
        }
      } else if (entry?.type === "custom" && entry.customType === HELPER_WORKING_DOCUMENT) {
        const data = record(entry.data);
        if (data?.owner === owner && typeof data.terminal === "string") {
          const replica = savedReplica(replicas, data.terminal);
          if (replica && typeof data.path === "string" && data.path.trim())
            replica.workingDocument = data.path.trim();
        }
      } else if (entry?.type === "custom" && entry.customType === HELPER_STOP_BASELINE) {
        const data = record(entry.data);
        if (
          data?.owner === owner &&
          typeof data.terminal === "string" &&
          typeof data.signature === "string"
        ) {
          const epoch = record(data.ownershipEpoch);
          const replica = savedReplica(replicas, data.terminal, !!epoch);
          if (
            replica &&
            (epoch ? savedEpochMatches(replica, epoch) : onBranch && !replica.ownerTerminal)
          ) {
            replica.after = data.signature;
            replica.transferBaseline = undefined;
          }
        }
      } else if (onBranch && entry?.type === "custom" && entry.customType === HELPER_TAMED) {
        const data = record(entry.data);
        if (data?.owner === owner && typeof data.terminal === "string") {
          const previous = savedReplica(replicas, data.terminal);
          if (previous?.ownerTerminal) continue;
          if (previous) replicas.delete(previous.terminal);
          const closed = finished.has(data.terminal)
            ? data.terminal
            : legacyKey(finished, data.terminal);
          if (closed) finished.delete(closed);
          const claim = record(data.claim);
          const replica: Replica = {
            terminal: data.terminal,
            name: typeof data.name === "string" ? data.name : data.terminal,
            kind: "subagent",
            restored: true,
          };
          if (
            typeof claim?.pid === "number" &&
            typeof claim.session === "string" &&
            typeof claim.revision === "number" &&
            typeof claim.terminal === "string"
          ) {
            replica.identity = { pid: claim.pid, session: claim.session };
            replica.revision = claim.revision;
            replica.active = claim.terminal;
            if (typeof claim.root === "string") replica.root = claim.root;
          }
          replicas.set(replica.terminal, replica);
        }
      } else if (
        entry?.type === "custom" &&
        (entry.customType === HELPER_ACTIVE || entry.customType === HELPER_WAKE_RESET)
      ) {
        const data = record(entry.data);
        if (data?.owner === owner && typeof data.terminal === "string") {
          const epoch = record(data.ownershipEpoch);
          const replica = savedReplica(replicas, data.terminal, !!epoch);
          if (
            replica &&
            (epoch ? savedEpochMatches(replica, epoch) : onBranch && !replica.ownerTerminal)
          ) {
            if (!replica.wakeFailure?.startsWith(WAKE_ATTEMPT_PREFIX))
              replica.wakeFailure = undefined;
            if (entry.customType === HELPER_ACTIVE) {
              replica.idleSince = undefined;
              replica.reminded = false;
              replica.transferBaseline = undefined;
              replica.after = undefined;
              replica.exitReported = false;
            }
          }
        }
      } else if (source.type === "custom" && source.customType === HELPER_IDENTITY) {
        const data = savedIdentity(source.data, owner);
        if (!data) continue;
        const replica = savedReplica(replicas, data.terminal, data.exact);
        if (replica) {
          if (onBranch || replica.ownerTerminal) applySavedIdentity(replica, data);
        } else if (onBranch && !data.exact) {
          // A watcher can verify identity while Pi is still executing a parallel tool batch.
          // Wait for that launch's result before trusting the identity for saved stop receipts.
          earlyIdentities.set(data.terminal, { data, timestamp: Date.parse(source.timestamp) });
        }
      } else if (entry?.type === "custom" && entry.customType === REPLICA_CLOSED) {
        const data = record(entry.data);
        if (data?.owner === owner && typeof data.terminal === "string") {
          const parked = record(data.parked);
          if (onBranch && typeof parked?.bookmark === "string" && typeof parked.name === "string") {
            const item = {
              terminal: typeof parked.terminal === "string" ? parked.terminal : data.terminal,
              bookmark: parked.bookmark,
              name: parked.name,
            };
            parkedItems.set(item.bookmark, item);
            unparked.delete(item.bookmark);
          }
          const epoch = record(data.ownershipEpoch);
          const replica = savedReplica(replicas, data.terminal, !!epoch);
          if (epoch) {
            if (!replica || !savedEpochMatches(replica, epoch)) continue;
          } else if (!onBranch || replica?.ownerTerminal) continue;
          if (replica) replicas.delete(replica.terminal);
          finished.add(replica?.terminal ?? data.terminal);
        }
      }
    }
    return {
      owner,
      replicas: [...replicas.values()],
      finished: [...finished],
      earlyIdentities: [...earlyIdentities],
      parked: [...parkedItems.values()],
      unparked: [...unparked],
      transfers: [...transfers.values()],
    };
  }

  /** Follow a replica until it is closed, ownership changes or the session changes. */
  follow(replica: Replica, cwd: string, admitted = false): void {
    this.followed.add(replica.terminal);
    for (const [terminal, existing] of this.follows) {
      const match =
        replica.ownerTerminal || existing.transferred
          ? terminal === replica.terminal
          : sameTerminal(terminal, replica.terminal);
      if (match) this.stopFollow(terminal, existing);
    }
    const controller = new AbortController();
    const owner = this.owner();
    const epoch = replicaEpoch(replica);
    this.follows.set(replica.terminal, {
      controller,
      epoch,
      baseline: stopDigest(replica.after) ?? replica.transferBaseline,
      transferred: replica.ownerTerminal !== undefined,
      kind: replica.kind ?? "replica",
      owner,
      name: replica.name,
      startedAt: replica.since ?? Date.now(),
      status: "following",
      statusSince: Date.now(),
      wakes: null,
      exitReported: replica.exitReported,
    });
    if (epoch && (admitted || replica.exitReported)) {
      const { terminal, root, session, pid } = epoch.target;
      const watched = {
        terminal,
        root,
        session,
        ...(pid && { pid }),
        revision: epoch.revision,
      };
      if (admitted) this.service.watchHelper(replica.terminal, watched);
      // Its Pi may have been restarted since, so this is no watch yet: see rememberExit.
      else this.service.rememberExit(replica.terminal, watched);
    }

    // A gain arrives while the App holds the fence. Register it now; read App state next tick.
    const start = () => {
      if (controller.signal.aborted) return;
      void this.run(replica, controller.signal, cwd, owner)
        .catch(() => {
          // Never disclose a helper's timeline when ownership cannot be verified.
        })
        .finally(() => {
          if (this.follows.get(replica.terminal)?.controller === controller) {
            this.follows.delete(replica.terminal);
            this.service.unadopt(replica.terminal, owner, true);
          }
        });
    };
    if (admitted) setImmediate(start);
    else start();
  }

  private stopFollow(key: string, follow: { controller: AbortController; owner: string }): void {
    follow.controller.abort();
    this.follows.delete(key);
    this.service.unadopt(key, follow.owner, true);
  }

  private followKey(terminal: string): string | undefined {
    return this.follows.has(terminal)
      ? terminal
      : (this.service.watchedKey(terminal) ?? legacyKey(this.follows.keys(), terminal));
  }

  async tame(
    source: string,
    action: "claim" | "release" | "status",
    cwd: string,
  ): Promise<{
    terminal: string;
    action: "claim" | "release" | "status";
    status?: "free" | "mine" | "other";
  }> {
    const target = address(source.startsWith("herdr:") ? source : `herdr:${source}`);
    if (!target || target.history)
      throw failure("HERDR_INVALID_ADDRESS", source, "Use a Herdr agent address.");
    if (process.env.HC_TERMINAL_ID && sameTerminal(target.terminal, process.env.HC_TERMINAL_ID))
      throw new Error("Cannot tame the calling agent");
    const owner = this.owner();
    const key = this.followKey(target.terminal) ?? target.terminal;
    const original = this.follows.get(key);
    const originalEpoch = original?.epoch;
    const terminal = await this.service.resolveWatchedTerminal(target.terminal);
    const value = await this.service.inspect(`herdr:${terminal}`);
    const identity = { pid: value.pid, session: value.session };
    const current = await ownership(this.service, terminal, "read", identity);
    if (owner !== this.owner()) throw new Error("Session changed; inspect the agent again");
    if (action === "status")
      return {
        terminal,
        action,
        status:
          current.owner === null ? "free" : current.owner.session === owner ? "mine" : "other",
      };
    const hasReplacement = () =>
      [key, this.followKey(target.terminal), this.followKey(terminal)].some((candidate) => {
        const follow = candidate === undefined ? undefined : this.follows.get(candidate);
        return follow !== undefined && follow !== original;
      });
    const epoch = originalEpoch ?? original?.epoch;
    const sameSession = epoch?.target.session === identity.session;
    if (
      this.follows.get(key) !== original ||
      hasReplacement() ||
      (epoch &&
        (!sameSession || epoch.revision !== current.revision) &&
        !(action === "claim" && current.owner === null))
    )
      throw failure(
        "HERDR_STALE_TARGET",
        `herdr:${target.terminal}`,
        "The helper's Pi or ownership changed. Check its current address and ownership.",
      );
    const root = sameSession ? epoch.target.root : undefined;
    const operation = { terminal, root: root ?? terminal, ...identity };

    if (action === "claim") {
      // A repeated claim must not replace an already verified follow.
      if (current.owner?.session === owner && epoch) return { terminal, action };
      const claimed = await ownership(this.service, terminal, "claim", identity);
      if (claimed.owner?.session !== owner || owner !== this.owner())
        throw new Error("Session changed; inspect ownership before retrying");
      if (
        hasReplacement() ||
        this.transferSupersedes(owner, { target: operation, revision: claimed.revision })
      )
        return { terminal, action };
      const name = value.name || target.terminal;
      this.pi.appendEntry(HELPER_TAMED, {
        terminal: key,
        name,
        owner,
        claim: { terminal, root, ...identity, revision: claimed.revision },
      });
      this.follow(
        {
          terminal: key,
          name,
          kind: "subagent",
          restored: false,
          root,
          active: terminal,
          identity,
          revision: claimed.revision,
        },
        cwd,
      );
    } else {
      if (current.owner?.session !== owner)
        throw new Error("Only the owner can release this agent");
      const released = await ownership(
        this.service,
        terminal,
        "release",
        identity,
        current.revision,
      );
      if (
        owner === this.owner() &&
        !hasReplacement() &&
        !this.transferSupersedes(owner, { target: operation, revision: released.revision })
      ) {
        // Close only the watch this CAS released, never whichever watch is live now.
        if (original && this.follows.get(key) === original) this.stopFollow(key, original);
        this.pi.appendEntry(REPLICA_CLOSED, {
          terminal: key,
          owner,
          ...(original?.transferred && { ownershipEpoch: epoch }),
        });
      }
    }
    return { terminal, action };
  }
  /**
   * The original closed the replica, by its full or bare address: stop following it and keep that across
   * reloads. A parked helper is closed too, and the record names its bookmark so a later read of the old
   * address can say where it went.
   */
  closed(address: string, parked?: { bookmark: string; name: string; terminal: string }): void {
    const mark = parked && { parked };
    if (parked)
      this.service.markParked(parked.terminal, { bookmark: parked.bookmark, name: parked.name });
    const terminal = this.followKey(address);
    if (terminal === undefined) {
      this.pi.appendEntry(REPLICA_CLOSED, { terminal: address, owner: this.owner(), ...mark });
      return;
    }
    const follow = this.follows.get(terminal);
    follow?.controller.abort();
    this.follows.delete(terminal);
    this.service.unadopt(terminal, follow?.owner, follow?.transferred);
    this.pi.appendEntry(REPLICA_CLOSED, {
      terminal,
      owner: this.owner(),
      ...(follow?.transferred && { ownershipEpoch: follow.epoch }),
      ...mark,
    });
  }

  /**
   * The Pi identity and owner revision a follow last verified for `address`. A park whose outcome is
   * unknown is repeated with it after the terminal is gone and cannot be inspected any more.
   */
  followIdentity(address: string): ParkTarget | undefined {
    const key = this.followKey(address);
    const epoch = key === undefined ? undefined : this.follows.get(key)?.epoch;
    const { pid } = epoch?.target ?? {};
    if (!epoch || typeof pid !== "number") return undefined;
    return {
      terminal: epoch.target.terminal,
      pid,
      session: epoch.target.session,
      revision: epoch.revision,
    };
  }

  stopAll(): void {
    for (const [terminal, follow] of this.follows) this.stopFollow(terminal, follow);
  }

  private async deliver(
    replica: Replica,
    owner: string,
    signal: AbortSignal,
    epoch: Pick<OwnershipReport, "target" | "revision">,
    text: string,
    details: Omit<ReplicaMessageDetails, "terminal" | "name" | "owner">,
    wake = true,
    attempt?: { id: string; fenced: boolean },
  ): Promise<boolean> {
    const content = hcTag(
      senderOf(details.currentTerminal ?? replica.terminal, replica.name),
      text,
    );
    const data: ReplicaMessageDetails = {
      terminal: replica.terminal,
      name: replica.name,
      owner,
      kind: replica.kind ?? "replica",
      ...details,
    };
    const request: OwnershipReport = {
      id: attempt?.id ?? randomUUID(),
      ...epoch,
      report: { customType: REPLICA_MESSAGE, content, details: { ...data }, wake },
    };
    let attemptedFence = attempt?.fenced ?? false;
    while (this.isActiveOwner(owner, signal)) {
      try {
        const { state } = await this.service.ownershipReport(request);
        if (state === "refused") {
          if (attempt) attempt.fenced = true;
          return false;
        }
        // A waking report can be discarded when Pi cancels its steer queue.
        // Confirm persistence through the same App fence and with the same ID.
        if (state === "persisted" || (state === "queued" && !wake)) return true;
        if (state === "unsupported") {
          if (replica.ownerTerminal || attemptedFence || !this.isActiveOwner(owner, signal))
            return false;
          // A positively identified old App cannot commit an ownership transfer.
          this.pi.sendMessage<ReplicaMessageDetails>(
            { customType: REPLICA_MESSAGE, content, display: false, details: data },
            wake ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: false },
          );
          if (details.signature !== undefined) this.recordAdmittedStop(epoch, details.signature);
          return true;
        }
        attemptedFence = true;
      } catch (error) {
        // Retry the same ID: a request that failed to return may already have reached Pi.
        if (!(error instanceof ResourceError && error.code === "HERDR_UNAVAILABLE"))
          attemptedFence = true;
      }
      if (attempt) {
        attempt.fenced = attemptedFence;
        return false;
      }
      await sleep(this.waiter.timing.pollMs, signal).catch(() => {});
    }
    return false;
  }

  private isActiveOwner(owner: string, signal: AbortSignal): boolean {
    return !signal.aborted && this.owner() === owner;
  }

  private persistIdentity(replica: Replica, owner: string, epoch: OwnershipEpoch): void {
    const key = replica.terminal;
    const { terminal, root, pid, session } = epoch.target;
    this.pi.appendEntry(HELPER_IDENTITY, {
      terminal: key,
      owner,
      pid,
      session,
      ...(key === root ? {} : { root }),
      ...(key === terminal ? {} : { active: terminal }),
      ...(replica.ownerTerminal && { exact: true }),
      revision: epoch.revision,
    });
  }

  /** Retire an old local address only when Core confirms absence and no ownership route survives. */
  private async retireMissing(
    replica: Replica,
    terminal: string,
    root: string,
    identity: { session: string } | undefined,
    owner: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!identity) return false;
    const target = await this.service.localCoreTarget(terminal);
    if (!target || !this.isActiveOwner(owner, signal)) return false;
    // Core rejects a terminal-filtered subscription after that terminal is removed.
    const events = new CoreEvents(target.endpoint, target.terminal, true);
    try {
      await events.wait(events.version, 1000, signal);
      if (!events.absent) return false;
      const version = events.version;
      // A prepared or committed Teleport keeps a route at the root, even after
      // the original terminal disappears. Never close that follow on a stale address.
      const route = await this.service.locateHelper(root, identity.session, {
        requireSupport: true,
      });
      if (route || version !== events.version || !this.isActiveOwner(owner, signal)) return false;
      const follow = this.follows.get(replica.terminal);
      if (follow?.controller.signal !== signal) return false;
      this.closed(replica.terminal);
      return true;
    } finally {
      events.close();
    }
  }

  private async stillOwned(
    terminal: string,
    identity: Identity,
    revision: number,
    owner: string,
    signal: AbortSignal,
    relocated: () => Promise<boolean>,
    ownerTerminal: string | undefined,
    gone: () => Promise<boolean>,
  ): Promise<boolean | "changed"> {
    while (!signal.aborted && owner === this.owner()) {
      try {
        const current = await ownership(this.service, terminal, "read", identity);
        signal.throwIfAborted();
        if (current.owner?.session !== owner && (await relocated())) return "changed";
        return (
          owner === this.owner() &&
          current.owner?.session === owner &&
          (!ownerTerminal || current.owner.terminal === ownerTerminal) &&
          current.revision === revision
        );
      } catch {
        if (await relocated()) return "changed";
        // A Pi that ended has no identity to read ownership by, and never will, whether it left a shell
        // or finished its terminal: waiting for the read would hold its exit notice back for good.
        // The App checks the owner and revision again before it admits that notice.
        if (await this.service.retainedExit(terminal).catch(() => undefined)) return true;
        if (await gone().catch(() => false)) return false;
        try {
          const latest = await this.service.inspect(`herdr:${terminal}`);
          if (latest.pid !== identity.pid || latest.session !== identity.session) return "changed";
        } catch {
          /* The target may be restarting; wait for it to answer. */
        }
        await sleep(this.waiter.timing.pollMs, signal).catch(() => {});
      }
    }
    return false;
  }

  /** Once the owner has a helper's exit notice, the helper is no longer pending work. */
  private exitKnown(terminal: string): void {
    const follow = this.follows.get(terminal);
    if (follow?.status === "exited") follow.exitReported = true;
  }

  private async run(
    replica: Replica,
    signal: AbortSignal,
    cwd: string,
    owner: string,
  ): Promise<void> {
    const started = await this.start(replica, signal, owner);
    if (!started) return;
    const { listed, revision } = started;
    let { root, identity } = started;
    if (signal.aborted || owner !== this.owner()) return;
    const target: Target = { source: `herdr:${listed}`, terminal: replica.terminal, listed };
    const persistIdentity = () => this.persistIdentity(replica, owner, epoch());
    const epoch = (): OwnershipEpoch => ({
      target: { terminal: target.listed, root, ...identity },
      revision,
    });
    const watchAddress = () => {
      const current = epoch();
      const follow = this.follows.get(replica.terminal);
      if (follow?.controller.signal === signal) follow.epoch = current;
      this.service.watchHelper(replica.terminal, {
        terminal: target.listed,
        root,
        session: identity.session,
        pid: identity.pid,
        revision,
      });
    };
    persistIdentity();
    watchAddress();
    const activity = { resumed: false, moved: false };
    const relocated = async () => {
      try {
        const route = await this.service.locateHelper(root, identity.session);
        if (
          !route ||
          route.revision !== revision ||
          route.terminal === target.listed ||
          signal.aborted ||
          owner !== this.owner()
        )
          return false;
        root = route.root;
        target.listed = route.terminal;
        target.source = `herdr:${route.terminal}`;
        activity.moved = true;
        watchAddress();
        persistIdentity();
        return true;
      } catch {
        // A missing route or connection is not proof of a handoff.
        return false;
      }
    };
    const gone = () => this.retireMissing(replica, target.listed, root, identity, owner, signal);
    let after = replica.after;
    let transferBaseline = replica.transferBaseline;
    let idleSince = replica.idleSince;
    let reminded = replica.reminded ?? false;
    let nextReminder: number | undefined;
    let reminderStatus = false;
    let reportedError = replica.reportedError;
    let wakeFailure = replica.wakeFailure;
    let wasWithUser = replica.after !== undefined && replica.after.includes('"with user"');
    let withUserSince = 0;
    const activityRecord = () => ({
      terminal: replica.terminal,
      owner,
      ...(replica.ownerTerminal && { ownershipEpoch: epoch() }),
    });
    const rememberBaseline = (signature: string) => {
      this.pi.appendEntry(HELPER_STOP_BASELINE, { ...activityRecord(), signature });
    };
    const resetWakeFailure = () => {
      if (
        !wakeFailure ||
        wakeFailure.startsWith(WAKE_ATTEMPT_PREFIX) ||
        signal.aborted ||
        owner !== this.owner()
      )
        return;
      wakeFailure = undefined;
      this.pi.appendEntry(HELPER_WAKE_RESET, activityRecord());
    };
    try {
      for (;;) {
        const reminderDelay = await this.reminderMs(cwd);
        const {
          observations,
          signature: current,
          eventDriven,
        } = await this.waiter.settle([target], signal, {
          after,
          same: sameStop,
          onStatus: (terminal, status) => {
            if (signal.aborted || owner !== this.owner()) return;
            reminderStatus = status === "idle" || status === "error";
            if (status === "asleep" || status === "waking") {
              idleSince = undefined;
              nextReminder = undefined;
            }
            if (status === "waking" || status === "working") resetWakeFailure();
            if (status === "working") {
              transferBaseline = undefined;
              if (!activity.resumed) {
                const follow = this.follows.get(replica.terminal);
                if (follow?.controller.signal === signal) follow.baseline = undefined;
                activity.resumed = true;
                if (after !== undefined || idleSince !== undefined)
                  this.pi.appendEntry(HELPER_ACTIVE, activityRecord());
              }
              idleSince = undefined;
              nextReminder = undefined;
              reminded = false;
            }
            const follow = this.follows.get(terminal);
            if (follow) {
              if (follow.status !== status) {
                follow.wakes =
                  status === "working"
                    ? true
                    : status === "exited" || status === "asleep"
                      ? false
                      : null;
                enterStatus(follow, status);
              }
            }
          },
          repeat: (observations) => {
            const value = observations[0].value;
            if (!value || (statusOf(value) !== "idle" && statusOf(value) !== "error")) return false;
            idleSince ??= Date.now();
            if (activity.resumed) return true;
            if (
              reminded ||
              reminderDelay <= 0 ||
              Date.now() < (nextReminder ?? idleSince + reminderDelay)
            )
              return false;
            if (value.inspection.pending?.some((item) => item.wakes === true)) {
              nextReminder = Date.now() + reminderDelay;
              return false;
            }
            return true;
          },
          alarm: () => {
            if (!reminderStatus || reminded || reminderDelay <= 0 || idleSince === undefined)
              return undefined;
            return (nextReminder ??= idleSince + reminderDelay);
          },
          beforePoll: async (agents) => {
            if (
              !agents.some(
                (agent) => agent.terminal === target.listed && agentStatusOf(agent) !== "exited",
              )
            )
              await relocated();
          },
          accept: ([{ value }]) => {
            const failure = wakeFailureOf(value);
            if (value && statusOf(value) !== "exited" && !failure) resetWakeFailure();
            return value?.state !== "asleep" || (!!failure && failure !== wakeFailure);
          },
        });
        const equivalent = eventDriven ? sameStop : (a: string, b: string) => a === b;
        signal.throwIfAborted();
        if (transferBaseline !== undefined && stopDigest(current) === transferBaseline) {
          this.exitKnown(replica.terminal);
          after = current;
          transferBaseline = undefined;
          continue;
        }
        const { value, exit: retained } = observations[0];
        const exit = value?.exit ?? retained;
        const reason = exitReason(exit);
        if (!value && !exit) {
          let exited: boolean;
          try {
            if (await relocated()) continue;
            const listedNow = (await this.service.list()).find(
              (item) => item.terminal === target.listed,
            );
            exited = listedNow
              ? agentStatusOf(listedNow) === "exited"
              : !!(await this.service.retainedExit(target.listed));
          } catch {
            exited = false;
          }
          if (!exited) {
            if (
              await this.retireMissing(replica, target.listed, root, identity, owner, signal).catch(
                () => false,
              )
            )
              return;
            const follow = this.follows.get(replica.terminal);
            // An unreadable state is no sign of a new Pi, so a reported exit stands.
            if (follow?.controller.signal === signal && !follow.exitReported) {
              enterStatus(follow, "following");
              follow.wakes = null;
            }
            await sleep(this.waiter.timing.pollMs, signal);
            continue;
          }
        }
        const status: Status = value ? statusOf(value) : "exited";
        const failedWake = wakeFailureOf(value);
        // An older App cannot identify who stopped the turn. Do not treat it as
        // new work for the parent, just as for a confirmed user stop.
        const labelOutage = value?.inspection.attendanceUnavailable === true;
        if (status === "stopped by user" || status === "interrupted") {
          after = current;
          rememberBaseline(current);
          idleSince = undefined;
          reminded = false;
          activity.resumed = false;
          if (!labelOutage) wasWithUser = false;
          continue;
        }
        const withUser = value?.inspection.withUser === true || (labelOutage && wasWithUser);
        if (withUser) {
          if (!wasWithUser) withUserSince = Date.now();
          wasWithUser = true;
        } else if (wasWithUser) {
          wasWithUser = false;
          const ownerWrote = this.waiter.service.recentSend(target.listed, withUserSince);
          const handoffStop =
            !ownerWrote && (status === "idle" || status === "error" || status === "waiting");
          if (!failedWake && (handoffStop || status === "working")) {
            // Mark as done has its own handoff notice; an owner write starts new work.
            after = current;
            rememberBaseline(current);
            idleSince = undefined;
            nextReminder = undefined;
            reminded = false;
            activity.resumed = false;
            continue;
          }
        }
        if (after !== undefined && !equivalent(current, after)) {
          idleSince = undefined;
          nextReminder = undefined;
          reminded = false;
        }
        const reminder =
          after !== undefined &&
          equivalent(current, after) &&
          (status === "idle" || status === "error") &&
          !activity.resumed;
        if (status === "idle" || status === "error") idleSince ??= Date.now();
        const final = status === "exited";
        const source = target.source;
        const orphans = final ? await this.orphansOf(target.listed, source) : undefined;
        const { wake, reason: wakeReason } = stopWake({
          status,
          final,
          wakeFailure: !!failedWake,
          value,
          reportedError,
          withUser,
        });
        let workingDocument = value?.inspection.workingDocument?.trim() || replica.workingDocument;
        if (workingDocument && workingDocument !== replica.workingDocument) {
          replica.workingDocument = workingDocument;
          this.pi.appendEntry(HELPER_WORKING_DOCUMENT, {
            terminal: replica.terminal,
            owner,
            path: workingDocument,
          });
        }
        if (wakeReason === "with user") {
          after = current;
          rememberBaseline(current);
          idleSince = undefined;
          nextReminder = undefined;
          reminded = false;
          activity.resumed = false;
          wasWithUser = true;
          continue;
        }
        if (final) {
          const labelDocument = await this.waiter.service.workingDocument(target.listed);
          if (labelDocument && labelDocument !== replica.workingDocument) {
            workingDocument = labelDocument;
            replica.workingDocument = labelDocument;
            this.pi.appendEntry(HELPER_WORKING_DOCUMENT, {
              terminal: replica.terminal,
              owner,
              path: labelDocument,
            });
          }
        }
        const frame: StopFrame = {
          kind: replica.kind,
          source,
          status,
          value,
          final,
          ...(reason && { reason }),
          ...(workingDocument && { workingDocument }),
          closed: intentionallyClosed(exit),
          failedWake: !!failedWake,
          wake,
          ...(orphans?.length && { orphans }),
        };
        // A reminder follows a notice that already delivered this timeline, so it renders none.
        const renderReport = reminder
          ? () =>
              idleReminder(
                replica.kind,
                source,
                status,
                Date.now() - (idleSince ?? Date.now()),
                value,
              )
          : await this.waiter.prepareReport(observations, cwd, {
              head: stopHead(frame),
              hint: stopHint(frame),
            });
        if (value && value.session !== identity.session) return;
        if (value && value.pid !== identity.pid) {
          const next = { pid: value.pid, session: value.session };
          const verified = await this.stillOwned(
            target.listed,
            next,
            revision,
            owner,
            signal,
            relocated,
            replica.ownerTerminal,
            gone,
          );
          if (verified === "changed") continue;
          if (!verified) return;
          identity = next;
          watchAddress();
          persistIdentity();
        }
        const verified = await this.stillOwned(
          target.listed,
          identity,
          revision,
          owner,
          signal,
          relocated,
          replica.ownerTerminal,
          gone,
        );
        if (verified === "changed") continue;
        if (!verified) return;
        if (value && !final) {
          let latest: Inspection;
          try {
            latest = await this.service.inspect(source);
          } catch {
            // A local Teleport or reload can replace the socket after settle.
            // Poll again rather than publishing an unconfirmed stop or abandoning the watch.
            await sleep(this.waiter.timing.pollMs, signal);
            continue;
          }
          signal.throwIfAborted();
          if (latest.session !== identity.session) return;
          if (latest.pid !== identity.pid) continue;
          if (statusOf(latest) !== status || signature([{ target, value: latest }]) !== current)
            continue;
        }
        signal.throwIfAborted();
        if (owner !== this.owner()) return;
        const follow = this.follows.get(replica.terminal);
        if (follow) {
          enterStatus(follow, status);
          const pending = value?.inspection.pending;
          follow.wakes = failedWake
            ? false
            : !pending || value.inspection.pendingOmitted
              ? null
              : pending.some((item) => item.wakes === true)
                ? true
                : pending.some((item) => item.wakes === null)
                  ? null
                  : false;
        }
        if (failedWake) {
          const accepted = await this.deliver(replica, owner, signal, epoch(), renderReport(), {
            ...(target.listed === replica.terminal ? {} : { currentTerminal: target.listed }),
            status,
            final: false,
            wakeFailure: failedWake,
            signature: current,
          });
          if (accepted) {
            wakeFailure = failedWake;
            transferBaseline = undefined;
          }
          continue;
        }
        const wasResumed = activity.resumed;
        activity.resumed = false;
        if (
          (!wasResumed || activity.moved) &&
          ((activity.moved && after !== undefined && equivalent(current, after) && !reminder) ||
            sameStopAfterRestart(after, current))
        ) {
          this.exitKnown(replica.terminal);
          after = current;
          continue;
        }
        const nextReportedError = errorKey(value);
        const accepted = await this.deliver(
          replica,
          owner,
          signal,
          { ...epoch(), target: noticeTarget(epoch().target, observations[0].identity) },
          renderReport(),
          {
            ...(target.listed === replica.terminal ? {} : { currentTerminal: target.listed }),
            signature: current,
            status,
            ...(exit !== undefined && { exit }),
            final: final && exit !== undefined,
            idleSince,
            reminded: reminded || reminder,
            ...(wake ? {} : { quiet: true }),
            ...(nextReportedError && { error: nextReportedError }),
          },
          wake,
        );
        if (!accepted) {
          activity.resumed = wasResumed;
          // The App may never admit a notice about an ended terminal; do not spin on it.
          if (final) await sleep(this.waiter.timing.pollMs, signal);
          continue;
        }
        this.exitKnown(replica.terminal);
        activity.moved = false;
        transferBaseline = undefined;
        if (reminder) reminded = true;
        reportedError = nextReportedError;
        if (intentionallyClosed(exit)) return;
        // A Pi can be restarted in the same kept terminal. Keep watching until
        // the owner closes it, even after reporting an exit.
        after = current;
      }
    } catch (error) {
      const verified = await this.stillOwned(
        target.listed,
        identity,
        revision,
        owner,
        signal,
        relocated,
        replica.ownerTerminal,
        gone,
      );
      if (
        verified === "changed" ||
        (verified &&
          error instanceof ResourceError &&
          (error.code === "HERDR_UNAVAILABLE" || error.code === "HERDR_WAIT_FAILED"))
      ) {
        // Cancellation can happen during the asynchronous ownership check.
        // oxlint-disable-next-line typescript/no-unnecessary-condition
        if (!signal.aborted && owner === this.owner())
          this.follow(
            {
              ...replica,
              restored: true,
              root,
              active: target.listed,
              identity,
              revision,
              after,
              transferBaseline,
              wakeFailure,
              idleSince,
              reminded,
              reportedError,
              exitReported: this.follows.get(replica.terminal)?.exitReported,
            },
            cwd,
          );
        return;
      }
      if (!verified) return;
      await this.deliver(
        replica,
        owner,
        signal,
        epoch(),
        `Following ${titleOf(replica.kind).toLowerCase()} ${replica.name} in ${target.source} failed: ${messageOf(error)}\nRead it, and call wait_for_agents for it when you need its next result.`,
        { status: "failed", final: true },
      );
    }
  }

  /** What a helper that is gone left running: its live descendants, now without an owner. */
  private async orphansOf(terminal: string, source: string): Promise<DescendantNode[]> {
    try {
      const reply = await this.waiter.service.descendants(terminal, source);
      return reply ? blockers(reply) : [];
    } catch {
      // The notice about the exit matters more than the list.
      return [];
    }
  }

  private async earlyExit(
    replica: Replica,
    terminal: string,
    signal: AbortSignal,
    owner: string,
    root: string,
  ): Promise<"reported" | "retry" | "stop"> {
    const retained = await this.service.retainedExit(terminal).catch(() => undefined);
    if (replica.identity && retained?.session && retained.session !== replica.identity.session)
      return "stop";
    const identity = retained?.session
      ? { session: retained.session, ...(retained.pid !== undefined && { pid: retained.pid }) }
      : replica.identity;
    // An ended Pi has no identity to read ownership by: the App reads its terminal without one.
    const expected = !retained && identity?.pid ? identity : undefined;
    let current: Ownership | undefined;
    while (!signal.aborted && owner === this.owner()) {
      try {
        current = await ownership(this.service, terminal, "read", expected);
        break;
      } catch {
        try {
          const latest = await this.service.inspect(`herdr:${terminal}`);
          if (identity && latest.session !== identity.session) return "stop";
          return "retry";
        } catch {
          /* Wait for ownership or a restarted Pi. */
        }
        await sleep(this.waiter.timing.pollMs, signal).catch(() => {});
      }
    }
    if (
      !current ||
      current.owner?.session !== owner ||
      (replica.ownerTerminal && current.owner.terminal !== replica.ownerTerminal) ||
      (replica.revision !== undefined && current.revision !== replica.revision) ||
      signal.aborted ||
      owner !== this.owner()
    )
      return "stop";
    const epoch = {
      target: noticeTarget({ terminal, root, ...(identity ?? { session: null }) }, retained),
      revision: current.revision,
    };
    const follow = this.follows.get(replica.terminal);
    if (follow?.controller.signal === signal && identity) {
      const known = { target: { terminal, root, ...identity }, revision: current.revision };
      follow.epoch = known;
      if (identity.pid) this.persistIdentity(replica, owner, known);
    }
    const source = `herdr:${terminal}`;
    const exit = retained?.exit;
    const reason = exitReason(exit);
    const stopped = signature([
      {
        target: { source, terminal: replica.terminal, listed: terminal },
        ...(exit !== undefined && { exit }),
        ...(retained !== undefined && { identity: retained }),
      },
    ]);
    const orphans = await this.orphansOf(terminal, source);
    const exited: StopFrame = {
      kind: replica.kind,
      source,
      status: "exited",
      value: undefined,
      final: true,
      ...(reason && { reason }),
      closed: intentionallyClosed(exit),
      wake: true,
      ...(orphans.length && { orphans }),
    };
    if (
      replica.after !== stopped &&
      (replica.transferBaseline === undefined || stopDigest(stopped) !== replica.transferBaseline)
    ) {
      const accepted = await this.deliver(
        replica,
        owner,
        signal,
        epoch,
        reason
          ? [stopHead(exited), stopHint(exited)].join("\n\n")
          : `${titleOf(replica.kind)} in ${source} exited before it could be inspected. Read its tab in Herdr for the error.`,
        {
          status: "exited",
          ...(exit !== undefined && { exit }),
          final: !!exit,
          signature: stopped,
          currentTerminal: terminal,
        },
      );
      if (!accepted) return "retry";
      replica.transferBaseline = undefined;
    }
    // The run loop has not started, so the follow learns here that its helper exited, and which Pi
    // it was, which a later delete needs.
    if (follow?.controller.signal === signal) {
      follow.wakes = false;
      enterStatus(follow, "exited");
      this.exitKnown(replica.terminal);
    }
    if (identity?.pid)
      this.service.watchHelper(replica.terminal, {
        terminal,
        root,
        session: identity.session,
        pid: identity.pid,
        revision: current.revision,
      });
    replica.after = stopped;
    return intentionallyClosed(exit) ? "stop" : "reported";
  }

  /** Wait until the helper answers and its ownership is verified. */
  private async start(
    replica: Replica,
    signal: AbortSignal,
    owner: string,
  ): Promise<{ listed: string; root: string; identity: Identity; revision: number } | undefined> {
    const source = `herdr:${replica.terminal}`,
      service = this.waiter.service;
    // A restored helper may not appear until its machine and Pi reconnect.
    const deadline = Date.now() + this.limits.startupMs;
    let reportedExit = false;
    let startupWarned = false;
    let warningAttempt: { id: string; fenced: boolean } | undefined;
    const warn = (epoch: Pick<OwnershipReport, "target" | "revision">) =>
      this.deliver(
        replica,
        owner,
        signal,
        epoch,
        `Could not verify startup of ${titleOf(replica.kind).toLowerCase()} ${replica.name} in ${source}. Inspect it in Herdr before taking further action.`,
        { status: "failed", final: false, reason: "startup-timeout" },
        true,
        (warningAttempt ??= { id: randomUUID(), fenced: false }),
      );
    for (;;) {
      const warningDue =
        !replica.restored && !reportedExit && !startupWarned && Date.now() >= deadline;
      let agent: Agent | undefined;
      let terminal = replica.active ?? replica.terminal;
      let root = replica.root ?? terminal;
      try {
        const agents = await service.list();
        const route = replica.identity
          ? await service.locateHelper(replica.root ?? replica.terminal, replica.identity.session)
          : null;
        if (route && replica.revision !== undefined && route.revision !== replica.revision) return;
        const exact = route?.terminal ?? terminal;
        agent = agents.find((item) => item.terminal === exact);
        if (
          !agent &&
          !route &&
          !replica.ownerTerminal &&
          !replica.identity &&
          (replica.restored || replica.since === undefined)
        ) {
          const matching = agents.filter((item) => sameTerminal(item.terminal, replica.terminal));
          if (matching.length === 1) agent = matching[0];
        }
        terminal = agent?.terminal ?? route?.terminal ?? terminal;
        root = route?.root ?? replica.root ?? terminal;
        if (agent && agentStatusOf(agent) !== "exited") {
          // A Pi restarted in the terminal of a reported exit is pending work again.
          const restarted = this.follows.get(replica.terminal);
          if (restarted?.controller.signal === signal && restarted.exitReported)
            enterStatus(restarted, "following");
          const physical = `herdr:${agent.terminal}`;
          const value = await service.inspect(physical).catch((error: unknown) => {
            if (!warningDue) throw error;
            return undefined;
          });
          // A timeline socket can be unavailable after a Pi has identified itself.
          // The App listing supplies that identity, but the report still needs a fresh edge.
          const identity = value
            ? { pid: value.pid, session: value.session }
            : listedIdentity(agent);
          if (!identity) throw new Error("The App has not verified the helper's Pi identity");
          const current = await ownership(service, agent.terminal, "read", identity);
          if (
            current.owner?.session !== owner ||
            (replica.ownerTerminal && current.owner.terminal !== replica.ownerTerminal) ||
            (replica.revision !== undefined && current.revision !== replica.revision) ||
            (replica.identity !== undefined && identity.session !== replica.identity.session) ||
            signal.aborted ||
            owner !== this.owner()
          )
            return undefined;
          if (!route && !replica.root) {
            // A tamed helper may already have migrated before this watch started.
            const known = await service
              .locateHelper(agent.terminal, identity.session)
              .catch(() => null);
            if (known?.terminal === agent.terminal && known.revision === current.revision)
              root = known.root;
          }
          if (value) {
            // The inherited timeline is not a stop; anything the replica did after the copy is.
            if (
              replica.after === undefined &&
              replica.since !== undefined &&
              !begun(value, replica.since)
            )
              replica.after = signature([
                {
                  target: { source: physical, terminal: replica.terminal, listed: agent.terminal },
                  value,
                },
              ]);
            return { listed: agent.terminal, root, identity, revision: current.revision };
          }

          const epoch = {
            target: { terminal: agent.terminal, root, ...identity },
            revision: current.revision,
          };
          if (!replica.identity) {
            replica.identity = identity;
            replica.revision = current.revision;
            replica.active = agent.terminal;
            replica.root = root;
            this.persistIdentity(replica, owner, epoch);
          }
          const follow = this.follows.get(replica.terminal);
          if (follow?.controller.signal === signal) follow.epoch = epoch;
          startupWarned = await warn(epoch);
        }
      } catch (error) {
        if (signal.aborted) return undefined;
        void error;
      }
      if (!reportedExit) {
        const exited = agent
          ? agentStatusOf(agent) === "exited"
          : !!(await service.retainedExit(terminal).catch(() => undefined));
        if (exited) {
          const exit = await this.earlyExit(replica, terminal, signal, owner, root);
          if (exit === "stop") return undefined;
          reportedExit = exit === "reported";
        } else if (
          !agent &&
          (await this.retireMissing(replica, terminal, root, replica.identity, owner, signal).catch(
            () => false,
          ))
        ) {
          return undefined;
        } else if (
          warningDue &&
          !agent &&
          replica.since !== undefined &&
          !replica.identity &&
          !replica.root
        ) {
          // A new helper may not have published a Pi session. Only the App can
          // admit this hint, against the exact launch owner and absent edge.
          startupWarned = await warn({
            target: { terminal, root: terminal, session: null, pid: null },
            revision: 0,
          });
        }
      }
      // Reinspect between attempts so a newly published identity or exit wins
      // over a stale startup hint.
      await sleep(this.waiter.timing.pollMs, signal).catch(() => {});
      if (!this.isActiveOwner(owner, signal)) return undefined;
    }
  }
}

/** Register the replicate tool and the delivery of replica stops. */
export function registerReplicate(
  pi: ExtensionAPI,
  waiter: AgentWaiter,
  owner: () => string,
  limits?: { startupMs: number; restoreMs?: number },
  reminderMs?: (cwd: string) => Promise<number>,
): ReplicaWatcher {
  const watcher = new ReplicaWatcher(pi, waiter, owner, limits, reminderMs);
  pi.on("session_start", (_event, ctx) => watcher.restore(ctx));
  pi.on("session_tree", (_event, ctx) => watcher.restore(ctx));
  pi.on("session_shutdown", () => watcher.dispose());
  registerOwnershipEvents(pi, {
    change: (event) => watcher.applyTransfer(event),
    baseline: (epoch) => watcher.transferBaseline(epoch),
    observed: (epoch, signature) => watcher.recordAdmittedStop(epoch, signature),
  });
  pi.registerMessageRenderer(TRANSFER_MESSAGE, hiddenNotice);
  pi.events.on("herdr:recovery-persisted", (event: unknown) => {
    const ctx = record(event)?.ctx as ExtensionContext | undefined;
    if (ctx) watcher.reconcile(ctx);
  });
  pi.registerMessageRenderer(REPLICA_MESSAGE, hiddenNotice);
  pi.registerTool({
    name: "tame",
    label: "Tame",
    description:
      "Use tame to follow a free Herdr agent as your helper, or to release a helper you own.",
    promptSnippet: "Take or release ownership of a Herdr helper.",
    promptGuidelines: [claimedHelperGuidance],
    parameters: Type.Object(
      {
        terminal: Type.String({
          minLength: 1,
          description: "Herdr agent address, such as herdr:workstation/t7.",
        }),
        action: Type.Optional(
          Type.Union([Type.Literal("claim"), Type.Literal("release"), Type.Literal("status")], {
            description:
              "Claim a free agent (default), release your helper, or check ownership with status.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const result = await watcher.tame(params.terminal, params.action ?? "claim", ctx.cwd);
      return {
        content: [
          {
            type: "text",
            text:
              result.action === "claim"
                ? `Following herdr:${result.terminal} as your helper. ${claimedHelperGuidance}`
                : result.action === "release"
                  ? `Released herdr:${result.terminal}.`
                  : `herdr:${result.terminal} ownership: ${result.status}.`,
          },
        ],
        details: result,
      };
    },
  });
  pi.registerTool({
    name: "replicate",
    label: "Replicate",
    description:
      "Use replicate to assign one substantial, self-contained block of your task to a copy of yourself while you work on a different block. It opens in the user's Herdr App, in its own space or without a tab under its owner in the sidebar. Each time the copy stops, its timeline arrives here as a message until you close it.",
    promptSnippet:
      "Run a self-contained block of your task in parallel with a copy of yourself while you work on a different block.",
    promptGuidelines: [
      "Use replicate when you need a result from a worker that needs your conversation. Use subagent for work you need back when a fresh agent has enough context, including a whole issue. Use agent only when the user explicitly asks for a separate, independent agent.",
      "Use replicate only from a task-ready state: you are already in the intended working location and understand the task. Do not replicate while still deciding the task, its scope, or where to work.",
      "Replicate a substantial, self-contained block: one you would otherwise do as a separate step and that needs no result from another block. Do small changes yourself.",
      "Replicas work in your directory at the same time. Give each replica that changes files its own area, such as a module or a set of files, and name it in the task. Read-only work, such as a review of your changes, needs no separate area.",
      "Before calling replicate, know what the replica must do, what result you expect back, and which different block you will work on yourself. If your next action after launching a replica would be to wait for it, do the work yourself instead.",
      launchedHelperGuidance,
      steerHelperGuidance,
      "Each time a replica stops, its timeline arrives as a message; a stop that needs nothing from you, such as a wait for its own background work or for the user's answer, arrives without waking you. When nothing significant happened and the replica keeps working, stay silent: end your turn without a message. Do not poll; after finishing your own block, end your turn.",
      "Do not commit while replicas run. After they finish, check the combined result and commit it yourself.",
      "If you are a replica, complete only your assignment. Unless it explicitly says to stay open and take new requests, stop when finished with a final message: what you did, the files you changed, and what is left or failed.",
    ],
    parameters: Type.Object(
      {
        name: Type.String({
          pattern: namePattern.source,
          description:
            "A task-specific name in lowercase kebab-case, such as check-auth-risks. It names the replica.",
        }),
        task: Type.String({
          minLength: 1,
          description:
            "The exact work the replica must complete, the files or modules it may change, and the result you expect back.",
        }),
        workingDocument: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "Path of the document the replica keeps current; shown in stop, handoff and exit notices.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("replicate"))} ${theme.fg("muted", oneLine(args.name))}`,
        0,
        0,
      );
    },
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      if (!namePattern.test(params.name))
        throw failure(
          "HERDR_INVALID_NAME",
          "herdr:",
          "Name the replica in lowercase kebab-case, such as check-auth-risks.",
        );
      if (!params.task.trim())
        throw failure("HERDR_INVALID_TASK", "herdr:", "Describe the replica's task.");
      const workingDocument = params.workingDocument?.trim() || undefined;
      if (workingDocument && /[\r\n]/u.test(workingDocument))
        throw failure("HERDR_INVALID_PATH", "herdr:", "Give a single-line working-document path.");
      const manager = ctx.sessionManager;
      const parentFile = manager.getSessionFile();
      if (!parentFile)
        throw failure(
          "HERDR_REPLICATE_UNSAVED",
          "herdr:",
          "This session is not saved, so it cannot be copied. Start Pi with a saved session to replicate.",
        );
      if (!ctx.model)
        throw failure("HERDR_REPLICATE_NO_MODEL", "herdr:", "Select a model before replicating.");
      // Capture the conversation before any await, so a later turn cannot change the copy.
      const since = Date.now();
      const entries: ForkEntry[] = manager.getBranch().map((entry) => ({ ...entry }));
      // Pi's projected context, after compaction and context edits, tells which tool calls are still open.
      const messages: ForkMessage[] = manager
        .buildSessionProjection()
        .messages.map((message) => ({ ...message }));
      const fork = await writeReplicaSession({
        parentFile,
        sessionDir: manager.getSessionDir(),
        cwd: ctx.cwd,
        name: params.name,
        entries,
        messages,
        callId: toolCallId,
        answer: `You are the replica "${params.name}" that this call created. Your assignment is the next message.`,
      });
      const thinking = pi.getThinkingLevel();
      let launched: { outcome?: unknown; terminal?: unknown; space?: unknown; tab?: unknown };
      const receipts: RecoveryReceipt[] = [];
      try {
        launched = await waiter.service.command(
          "agent.replicate",
          {
            name: params.name,
            session: fork.file,
            folder: ctx.cwd,
            model: `${ctx.model.provider}/${ctx.model.id}`,
            thinking,
            task: await waiter.service.tagged(replicaAssignment(params.name, params.task)),
          },
          "herdr:",
          toolCallId,
          receipts,
        );
      } catch (error) {
        const reason = messageOf(error);
        const refused =
          error instanceof ResourceError
            ? error.effect === "not-applied"
            : /Unsupported Herdr bridge command|^agent\.replicate /u.test(reason);
        // Nothing started, so the prepared copy is not needed.
        if (refused) await rm(fork.file, { force: true });
        if (error instanceof ResourceError) throw error;
        if (/Unsupported Herdr bridge command/iu.test(reason))
          throw failure(
            "HERDR_REPLICATE_UNSUPPORTED",
            "herdr:",
            "Update Herdr App, then reload Pi to replicate.",
          );
        if (refused) throw failure("HERDR_REPLICATE_REFUSED", "herdr:", reason);
        // The App may have opened the tab before the reply was lost.
        throw failure(
          "HERDR_REPLICATE_FAILED",
          "herdr:",
          `${reason}. Read herdr: before replicating again: the replica may be running.`,
          "unknown",
        );
      }
      if (typeof launched.terminal !== "string" || !launched.terminal)
        throw failure(
          "HERDR_INVALID_REPLY",
          "herdr:",
          "Herdr did not return the replica's terminal. Read herdr: before replicating again.",
          "unknown",
        );
      if (launched.outcome === "unknown") {
        const source = `herdr:${launched.terminal}`;
        throw failure(
          "HERDR_OUTCOME_UNKNOWN",
          source,
          `The replica's startup in ${source} is unconfirmed. Read it and use tame to follow it; do not start a duplicate.`,
          "unknown",
        );
      }
      if (workingDocument)
        await waiter.service.setWorkingDocument(launched.terminal, workingDocument);
      const details: ReplicaDetails = {
        terminal: launched.terminal,
        name: params.name,
        owner: owner(),
        since,
        kind: "replica",
        session: fork.id,
        herdrReceipts: receipts,
        ...(typeof launched.space === "string" ? { space: launched.space } : {}),
        ...(typeof launched.tab === "string" ? { tab: launched.tab } : {}),
        ...(workingDocument && { workingDocument }),
      };
      watcher.follow(
        {
          terminal: details.terminal,
          name: details.name,
          since,
          restored: false,
          ...(workingDocument && { workingDocument }),
        },
        ctx.cwd,
      );
      const source = `herdr:${details.terminal}`;
      return {
        content: [
          {
            type: "text",
            text: `Replica ${params.name} started in ${source}, ${helperPlacement(details)}, working in ${ctx.cwd}. Each time it stops, its timeline arrives here as a message. ${steerHelperGuidance} ${launchedHelperGuidance}`,
          },
        ],
        details,
      };
    },
  });
  return watcher;
}
