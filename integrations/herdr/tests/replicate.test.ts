import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  HELPER_ACTIVE,
  HELPER_IDENTITY,
  HELPER_TAMED,
  REPLICA_CLOSED,
  REPLICA_MESSAGE,
  ReplicaWatcher,
  replicaAssignment,
  type ReplicaMessageDetails,
} from "#herdr/replicate.ts";
import type { OwnershipReport, Receipt, WatchChange } from "#herdr/ownership-events.ts";
import { HerdrService } from "#herdr/service.ts";
import { AgentWaiter } from "#herdr/wait.ts";
import { registerCheckpoint } from "#herdr/checkpoint.ts";
import { helperPendingItem } from "#herdr/pending.ts";
import type { AgentExit } from "#herdr/timeline.ts";
import type { PendingItem } from "#herdr/pending.ts";
import {
  admitFinished,
  descendantsRefusal,
  finishedInspect,
  finishedSummary,
  leftShellSummary,
  savedNotice,
  removeRefusal,
  staleOwnership,
  trackedCommand,
} from "./fixtures/exited-helper.ts";

type Fake = {
  terminal: string;
  status: string;
  state?: string;
  slept_at?: number;
  wake_error?: string | null;
  wake_attempt_id?: string;
  busy?: boolean;
  pendingQuestion?: string;
  lastError?: string;
  failed?: boolean;
  aborted?: boolean;
  withUser?: boolean;
  workingDocument?: string;
  reply: string;
  at?: string;
  listed: boolean;
  answers: boolean;
  pid?: number;
  session?: string;
  ownedBy?: string | null;
  revision?: number;
  requireExpected?: boolean;
  releaseFails?: boolean;
  holdReply?: (command: string, args: Record<string, unknown>) => Promise<void> | undefined;
  route?: { root: string; moved: boolean };
  retainedExit?: boolean;
  /** The Pi is gone and only a shell is left: its ownership cannot be read by identity any more. */
  piGone?: boolean;
  exit?: AgentExit;
  /** The Pi ended with its terminal; the App answers as it does for a finished terminal. */
  finished?: boolean;
  /** The Pi ended and left its terminal to a shell; the App answers as it does then. */
  leftShell?: boolean;
  /** Live agents a finished helper still owns, as agent.descendants reports them. */
  ownsLive?: boolean;
  /** Bridge commands the App does not answer for now. */
  unanswered?: ReadonlySet<string>;
  /** Called at each bridge command, to watch what the owner holds meanwhile. */
  onCommand?: () => void;
  inspectFailures?: number;
  ownershipReadFailures?: number;
  bridgeUnavailable?: boolean;
  locateUnsupported?: boolean;
  ownershipReport?: (args: OwnershipReport) => Promise<Receipt>;
  missingListCalls?: number;
  failMissingListAt?: number;
  pending?: {
    kind: string;
    summary: string;
    state: string;
    wakes: boolean | null;
    startedAt: number;
  }[];
  pendingSnapshot?: () => Fake["pending"];
};
const inherited = "2026-11-19T00:00:00Z";
/** Give the fake replica a reply it wrote now, after the copy. */
const answer = (replica: Fake, reply: string) => {
  replica.reply = reply;
  replica.at = new Date(Date.now() + 1).toISOString();
};

/** A Herdr bridge with mutable helpers and a Pi that records delivered messages. */
function harness(
  primary: Fake,
  owner = "owner",
  budget = async () => 3000,
  reminderMs = 300_000,
  helpers = [primary],
  coreEndpoint?: string,
) {
  const sent: { content: string; details: ReplicaMessageDetails; options: unknown }[] = [];
  const entries: { customType: string; data: unknown }[] = [];
  const commands: string[] = [];
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const events = {
    emit(_name: string, request: { provide(api: unknown): void }) {
      if (primary.bridgeUnavailable) return;
      const bridge = {
        version: 1,
        async origin() {
          return { terminal: "local/t1", pid: 10, session: owner };
        },
        ...(primary.ownershipReport && { ownershipReport: primary.ownershipReport }),
        async command(name: string, args: Record<string, unknown>) {
          commands.push(name);
          calls.push({ name, args });
          const replica = helpers.find((helper) => helper.terminal === args.terminal) ?? primary;
          replica.onCommand?.();
          if (replica.unanswered?.has(name)) throw new Error("fixture: the App does not answer");
          if (name === "agent.helper-locate") {
            if (replica.locateUnsupported) throw new Error("Unsupported Herdr bridge command");
            if (
              !replica.route?.moved ||
              replica.ownedBy === null ||
              args.session !== (replica.session ?? "replica-session")
            )
              return null;
            if (args.terminal !== replica.route.root && args.terminal !== replica.terminal)
              return null;
            return {
              terminal: replica.terminal,
              root: replica.route.root,
              revision: replica.revision ?? 0,
            };
          }
          if (
            replica.route &&
            ["agent.inspect", "agent.ownership", "agent.send", "agent.remove"].includes(name) &&
            args.terminal !== replica.terminal
          )
            throw new Error("fixture: terminal no longer hosts this Pi");
          if (replica.leftShell) {
            if (name === "agent.list") return { agents: [] };
            if (name === "agent.inspect") {
              if (args.screen === false) return leftShellSummary(replica.terminal);
              throw new Error("No Pi answers in this terminal yet");
            }
            if (name === "agent.ownership") {
              if (args.expected) throw new Error(staleOwnership);
              return { owner: { terminal: "t1", session: owner }, revision: replica.revision ?? 0 };
            }
          }
          if (replica.finished) {
            if (name === "agent.list") return { agents: [] };
            if (name === "agent.inspect")
              return args.screen === false
                ? finishedSummary(replica.terminal)
                : finishedInspect(replica.terminal);
            if (name === "agent.ownership") {
              if (args.expected) throw new Error(staleOwnership);
              if (replica.holdReply) await replica.holdReply(name, args);
              return { owner: { terminal: "t1", session: owner }, revision: replica.revision ?? 0 };
            }
            if (name === "agent.descendants") {
              if (replica.ownsLive)
                return {
                  target: { terminal: args.terminal, state: "finished", owner: null },
                  descendants: [
                    {
                      terminal: "t10",
                      name: "child",
                      relation: "subagent",
                      state: "live",
                      status: "working",
                      depth: 1,
                      parent: args.terminal,
                      orphan: true,
                    },
                  ],
                };
              throw new Error(descendantsRefusal(replica.terminal));
            }
            if (name === "agent.remove") throw new Error(removeRefusal);
          }
          if (name === "agent.list") {
            if (!replica.listed) {
              replica.missingListCalls = (replica.missingListCalls ?? 0) + 1;
              if (replica.missingListCalls === replica.failMissingListAt)
                throw new Error("temporary list failure");
            }
            return {
              agents: helpers
                .filter((helper) => helper.listed)
                .map((helper) => ({
                  terminal: helper.terminal,
                  name: "r",
                  state: helper.state ?? "live",
                  status: helper.status,
                  pid: helper.pid ?? 7,
                  session: helper.session ?? "replica-session",
                })),
            };
          }
          if (name === "agent.inspect") {
            if (replica.retainedExit && args.screen === false)
              return {
                terminal: args.terminal,
                state: replica.state ?? "finished",
                exited: true,
                exit: replica.exit,
                pid: replica.pid ?? 7,
                session: replica.session ?? "replica-session",
              };
            if ((replica.inspectFailures ?? 0) > 0) {
              replica.inspectFailures = (replica.inspectFailures ?? 0) - 1;
              throw new Error("fixture: socket replaced");
            }
            if (!replica.listed || !replica.answers)
              throw new Error("No Pi answers in this terminal yet");
            const inspected = {
              terminal: args.terminal,
              name: "r",
              state: replica.state ?? "live",
              status: replica.status,
              ...(replica.exit && { exit: replica.exit, exited: true }),
              slept_at: replica.slept_at,
              wake_error: replica.wake_error,
              wake_attempt_id: replica.wake_attempt_id,
              pid: replica.pid ?? 7,
              session: replica.session ?? "replica-session",
              inspection: {
                busy: replica.busy ?? replica.status === "working",
                failed: replica.failed ?? false,
                aborted: replica.aborted ?? false,
                pending: replica.pendingSnapshot?.() ?? replica.pending,
                pendingQuestion: replica.pendingQuestion,
                lastError: replica.lastError,
                ...(replica.withUser && { withUser: true }),
                ...(replica.workingDocument && { workingDocument: replica.workingDocument }),
                omitted: { calls: 0, reasoning: 0 },
                events: [{ kind: "reply", at: replica.at ?? inherited, text: replica.reply }],
              },
            };
            if (replica.holdReply) await replica.holdReply(name, args);
            return inspected;
          }
          if (name === "agent.ownership") {
            if (replica.piGone && args.expected)
              throw new Error("The target Pi changed; inspect it again before changing ownership");
            if (args.action === "read" && (replica.ownershipReadFailures ?? 0) > 0) {
              replica.ownershipReadFailures = (replica.ownershipReadFailures ?? 0) - 1;
              throw new Error("temporary ownership failure");
            }
            if (args.action === "release" && replica.releaseFails)
              throw new Error("release failed");
            if (replica.requireExpected && !args.expected)
              throw new Error("expected identity required");
            const current = replica.ownedBy === undefined ? owner : replica.ownedBy;
            if (args.action === "claim") {
              if (current && current !== owner)
                throw Object.assign(new Error("already owned"), { code: "HERDR_OWNERSHIP_BUSY" });
              replica.ownedBy = owner;
              replica.revision = (replica.revision ?? 0) + 1;
            } else if (args.action === "release") {
              if (current !== owner || args.revision !== (replica.revision ?? 0))
                throw new Error("ownership changed");
              replica.ownedBy = null;
              replica.revision = (replica.revision ?? 0) + 1;
            }
            const result = {
              owner: (replica.ownedBy === undefined ? owner : replica.ownedBy)
                ? {
                    terminal: "t1",
                    session: replica.ownedBy === undefined ? owner : replica.ownedBy,
                  }
                : null,
              revision: replica.revision ?? 0,
            };
            if (replica.holdReply) await replica.holdReply(name, args);
            return result;
          }
          if (name === "agent.send") return { outcome: "submitted" };
          if (name === "agent.remove") return { outcome: "removed" };
          if (name === "agent.descendants")
            return {
              target: { terminal: args.terminal, state: "live", owner: null },
              descendants: [],
            };
          throw new Error(`unexpected ${name}`);
        },
      };
      request.provide({ ...bridge, commandTracked: trackedCommand(bridge.command) });
    },
  };
  const service = new HerdrService({ events } as never, () => owner, {
    HC_TERMINAL_ID: "t1",
    HC_TERMINAL_SOCKET: coreEndpoint,
  });
  const waiter = new AgentWaiter(service, budget, {
    pollMs: 1,
    sendGraceMs: 5000,
    maxFailures: 50,
  });
  const listeners = new Map<string, (value: unknown) => void>();
  const pi = {
    events: {
      on: (name: string, listener: (value: unknown) => void) => {
        listeners.set(name, listener);
        return () => {
          listeners.delete(name);
        };
      },
    },
    sendMessage(message: { content: string; details: ReplicaMessageDetails }, options: unknown) {
      sent.push({ ...message, options });
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ customType, data });
    },
  };
  const watcher = new ReplicaWatcher(
    pi as never,
    waiter,
    () => owner,
    {
      startupMs: 2000,
    },
    async () => reminderMs,
  );
  return { service, watcher, sent, entries, commands, calls, listeners };
}
const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
/** Hold one reply after the bridge has already read or changed the App state. */
function holdReply(replica: Fake, command: string, action?: string) {
  let signalHeld = () => {};
  let resume = () => {};
  const held = new Promise<void>((resolve) => {
    signalHeld = resolve;
  });
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  replica.holdReply = (name, args) => {
    if (name !== command || (action !== undefined && args.action !== action)) return;
    replica.holdReply = undefined;
    signalHeld();
    return resumed;
  };
  return { held, resume };
}

function sessionContext(h: ReturnType<typeof harness>) {
  const entries = () =>
    h.entries.map((entry, index) => ({ ...entry, id: String(index), type: "custom" }));
  return {
    cwd: "/repo",
    ui: { setStatus() {} },
    sessionManager: { getBranch: entries, getEntries: entries },
  } as never;
}

/** A reminder names the helper and how long it has waited, without the timeline its notice delivered. */
const expectOneLineReminder = (content: string, deliveredReply: string) => {
  const body = /^<hc from="[^"]*">([\s\S]*)<\/hc>$/u.exec(content)?.[1] ?? "";
  expect(body).not.toContain("\n");
  expect(body).toContain("herdr:t9");
  expect(body).toMatch(/\d+s|\d+m/u);
  expect(body).not.toContain(deliveredReply);
};

/** What the owner reports as pending work, which park refuses on. */
function pendingOf(h: ReturnType<typeof harness>): PendingItem[] {
  const items: PendingItem[] = [];
  h.listeners.get("agent:pending-work")?.({
    version: 1,
    add: (item: PendingItem) => items.push(item),
  });
  return items;
}

describe("a helper whose Pi exited", () => {
  /** A helper of an App that takes ownership reports; `reports` holds the notices it admitted. */
  function helper(reports: OwnershipReport[] = [], terminal = "t9") {
    const replica = {
      terminal,
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
      async ownershipReport(report: OwnershipReport): Promise<Receipt> {
        const receipt: Receipt = replica.finished ? admitFinished(report) : { state: "persisted" };
        if (receipt.state === "persisted") reports.push(report);
        return receipt;
      },
    } as Fake & { ownershipReport(report: OwnershipReport): Promise<Receipt> };
    return replica;
  }
  const followed = (h: ReturnType<typeof harness>) =>
    until(() => h.entries.some((item) => item.customType === "herdr-helper-identity"));
  /** Follow a working helper, end its Pi with its terminal and wait for the notice. */
  async function exitedHelper(terminal?: string) {
    const reports: OwnershipReport[] = [];
    const replica = helper(reports, terminal);
    const h = harness(replica);
    h.watcher.follow({ terminal: replica.terminal, name: "r", restored: false }, "/repo");
    await followed(h);
    await until(() => pendingOf(h)[0]?.state === "working");
    replica.finished = true;
    await until(() => reports.length > 0);
    return { replica, h, reports };
  }

  it("delivers the exit notice once and then stops counting as pending", async () => {
    const { h, reports } = await exitedHelper();
    try {
      expect(reports[0].report.details).toMatchObject({ status: "exited", final: true });
      await until(() => pendingOf(h).length === 0);
      await settle();
      expect(reports).toHaveLength(1);
      expect(h.watcher.count).toBe(1);
    } finally {
      h.watcher.stopAll();
    }
  });

  /** The owner's session up to its helper: the launch, and what the watch saved of it. */
  const watchedEntries = (h: ReturnType<typeof harness>, terminal = "t9") => [
    {
      type: "custom",
      customType: "herdr-helper-tamed",
      data: { terminal, name: "r", owner: "owner" },
    },
    ...h.entries.map((entry) => ({ ...entry, type: "custom" })),
  ];
  const sessionOf = (entries: object[]) => {
    const branch = entries.map((entry, index) => ({ ...entry, id: String(index) }));
    return {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    } as never;
  };
  /** The compaction checkpoint the owner would take of these entries. */
  const checkpointOf = (h: ReturnType<typeof harness>, entries: object[]) => ({
    type: "custom",
    customType: "pi-compact:checkpoint",
    data: {
      version: 1,
      owner: "herdr",
      state: { replica: h.watcher.snapshot(sessionOf(entries)) },
    },
  });
  /** A reloaded owner: a fresh extension that restores this session. */
  const reloaded = (replica: Fake, entries: object[]) => {
    const h = harness(replica);
    h.watcher.restore(sessionOf(entries));
    return h;
  };
  /** An owner whose session holds the helper's exit notice, as before a reload. */
  async function reportedExit(terminal?: string) {
    const exited = await exitedHelper(terminal);
    await until(() => pendingOf(exited.h).length === 0);
    exited.h.watcher.stopAll();
    const notice = savedNotice(exited.reports[0], "owner");
    const entries = [...watchedEntries(exited.h, terminal), notice];
    return { ...exited, notice, entries };
  }

  it.each([
    "no checkpoint",
    "a compaction checkpoint from before the notice",
    "a compaction checkpoint from after the notice",
  ])("does not report the exit again after the owner reloads, with %s", async (checkpoint) => {
    const { replica, h, reports, notice, entries } = await reportedExit();
    // The receiver saves whose exit the notice told of, and names no Pi for a finished terminal.
    expect(notice.details).toMatchObject({
      ownershipEpoch: { target: { session: null, pid: null }, revision: 0 },
    });
    const before = watchedEntries(h);
    const sessions: Record<string, object[]> = {
      "no checkpoint": entries,
      "a compaction checkpoint from before the notice": [
        ...before,
        checkpointOf(h, before),
        notice,
      ],
      "a compaction checkpoint from after the notice": [...entries, checkpointOf(h, entries)],
    };
    const next = reloaded(replica, sessions[checkpoint] ?? []);
    try {
      expect(pendingOf(next)).toEqual([]);
      await settle();
      await settle();
      expect(reports).toHaveLength(1);
      expect(pendingOf(next)).toEqual([]);
    } finally {
      next.watcher.stopAll();
    }
  });

  it.each([
    [
      "a notice of another revision",
      (entries: object[], notice: ReturnType<typeof savedNotice>) => [
        ...entries.slice(0, -1),
        {
          ...notice,
          details: {
            ...notice.details,
            ownershipEpoch: {
              ...(notice.details.ownershipEpoch as object),
              revision: 1,
            },
          },
        },
      ],
    ],
    [
      "activity saved after the notice",
      (entries: object[]) => [
        ...entries,
        { type: "custom", customType: HELPER_ACTIVE, data: { terminal: "t9", owner: "owner" } },
      ],
    ],
  ])("reports the exit again after a reload over %s", async (_, change) => {
    const { replica, reports, notice, entries } = await reportedExit();
    const next = reloaded(replica, change(entries, notice));
    try {
      await until(() => reports.length === 2);
    } finally {
      next.watcher.stopAll();
    }
  });

  // A follow keeps the address with its machine; the owner may name the terminal without it.
  it.each(["t9", "local/t9"])("is deleted right after a reload without a read: %s", async (at) => {
    const { replica, reports, entries } = await reportedExit(at);
    const next = reloaded(replica, entries);
    try {
      expect(await next.service.remove("herdr:t9")).toEqual({ kind: "code", code: 1 });
      expect(next.commands).not.toContain("agent.remove");
      expect(reports).toHaveLength(1);
    } finally {
      next.watcher.stopAll();
    }
  });

  it("is deleted when the follow verifies it while the delete is checking it", async () => {
    const { replica, entries } = await reportedExit();
    const next = reloaded(replica, entries);
    // The first ownership read is the delete's: the restored follow is still finding the helper.
    const read = holdReply(replica, "agent.ownership", "read");
    const removed = next.service.remove("herdr:t9");
    try {
      await read.held;
      await until(() => next.service.watchedKey("t9") !== undefined);
      read.resume();
      await expect(removed).resolves.toEqual({ kind: "code", code: 1 });
    } finally {
      next.watcher.stopAll();
    }
  });

  it.each([
    [
      "a Pi was restarted in its terminal",
      (replica: Fake) => {
        replica.finished = false;
        replica.pid = 8;
      },
    ],
    [
      "the App does not say whether it exited",
      (replica: Fake) => {
        replica.unanswered = new Set(["agent.list", "agent.inspect", "agent.ownership"]);
      },
    ],
  ])("still needs a read right after a reload when %s", async (_, change) => {
    const { replica, entries } = await reportedExit();
    change(replica);
    const next = reloaded(replica, entries);
    try {
      await expect(next.service.remove("herdr:t9")).rejects.toMatchObject({
        code: "HERDR_READ_FIRST",
      });
      expect(next.commands).not.toContain("agent.remove");
    } finally {
      next.watcher.stopAll();
    }
  });

  it("stays pending until its exit notice is delivered", async () => {
    const replica = helper();
    const admit = replica.ownershipReport;
    let accept = false;
    replica.ownershipReport = async (report) => (accept ? admit(report) : { state: "refused" });
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await followed(h);
      replica.finished = true;
      await until(() => pendingOf(h)[0]?.state === "exited");
      await settle();
      expect(pendingOf(h)).toHaveLength(1);
      accept = true;
      await until(() => pendingOf(h).length === 0);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("is reported and not pending when it exited while the owner reloaded", async () => {
    const reports: OwnershipReport[] = [];
    const replica = helper(reports);
    replica.finished = true;
    const h = harness(replica);
    try {
      h.watcher.follow(
        {
          terminal: "t9",
          name: "r",
          restored: true,
          identity: { pid: 7, session: "replica-session" },
          revision: 0,
        },
        "/repo",
      );
      await until(() => reports.length > 0);
      expect(reports[0].report.details).toMatchObject({ status: "exited", final: true });
      await until(() => pendingOf(h).length === 0);
      await settle();
      expect(reports).toHaveLength(1);
      await h.service.remove("herdr:t9");
    } finally {
      h.watcher.stopAll();
    }
  });

  /** Enough bridge commands to pass the waiter's limit of failed polls. */
  const manyCommands = async (h: ReturnType<typeof harness>) => {
    const before = h.commands.length;
    await until(() => h.commands.length > before + 200);
  };
  /** How often the owner counted pending work at a bridge command from now on. */
  const countPending = (replica: Fake, h: ReturnType<typeof harness>) => {
    const seen = { pending: 0 };
    replica.onCommand = () => (seen.pending += pendingOf(h).length);
    return seen;
  };
  const everyRead = ["agent.list", "agent.inspect", "agent.ownership"];

  it.each([
    ["its timeline", ["agent.inspect"]],
    ["any read", everyRead],
  ])("stays done while the App does not answer %s and after it does", async (_, unanswered) => {
    const { replica, h, reports } = await exitedHelper();
    try {
      await until(() => pendingOf(h).length === 0);
      const seen = countPending(replica, h);
      replica.unanswered = new Set(unanswered);
      await manyCommands(h);
      replica.unanswered = undefined;
      await manyCommands(h);
      expect(seen.pending).toBe(0);
      expect(pendingOf(h)).toEqual([]);
      expect(reports).toHaveLength(1);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("stays done when the owner reloads while the App does not answer", async () => {
    const { replica, h, reports } = await exitedHelper();
    await until(() => pendingOf(h).length === 0);
    const branch = [
      {
        type: "custom",
        customType: "herdr-helper-tamed",
        data: { terminal: "t9", name: "r", owner: "owner" },
      },
      ...h.entries.map((entry) => ({ ...entry, type: "custom" })),
      savedNotice(reports[0], "owner"),
    ];
    try {
      replica.unanswered = new Set(everyRead);
      h.watcher.restore({
        cwd: "/repo",
        ui: { setStatus() {} },
        sessionManager: { getBranch: () => branch, getEntries: () => branch },
      } as never);
      const seen = countPending(replica, h);
      await manyCommands(h);
      replica.unanswered = undefined;
      await manyCommands(h);
      expect(seen.pending).toBe(0);
      expect(pendingOf(h)).toEqual([]);
      expect(reports).toHaveLength(1);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("is omitted from the list the owner recovers after compaction", async () => {
    const { h } = await exitedHelper();
    try {
      expect(await h.watcher.recoveryItems("owner")).toEqual([]);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("can be deleted although the App no longer lists it", async () => {
    const { h } = await exitedHelper();
    try {
      await expect(h.service.remove("herdr:t9")).resolves.toEqual({ kind: "code", code: 1 });
      // Nothing is left to close, and a request the App would refuse ends with an unknown outcome.
      expect(h.commands).not.toContain("agent.remove");
    } finally {
      h.watcher.stopAll();
    }
  });

  it("has its terminal closed by delete when its Pi left a shell in it", async () => {
    const replica = helper();
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await followed(h);
      replica.leftShell = true;
      await h.service.remove("herdr:t9");
      expect(h.calls.find((call) => call.name === "agent.remove")?.args).toEqual({
        terminal: "t9",
        pid: 7,
        session: "replica-session",
      });
    } finally {
      h.watcher.stopAll();
    }
  });

  it("is not deleted while it still owns a live agent", async () => {
    const { replica, h } = await exitedHelper();
    try {
      replica.ownsLive = true;
      await expect(h.service.remove("herdr:t9")).rejects.toMatchObject({
        code: "HERDR_DELETE_HAS_CHILDREN",
      });
    } finally {
      h.watcher.stopAll();
    }
  });

  it("says that it exited when read", async () => {
    const { h } = await exitedHelper();
    try {
      await expect(h.service.inspect("herdr:t9")).rejects.toMatchObject({
        code: "HERDR_AGENT_EXITED",
      });
    } finally {
      h.watcher.stopAll();
    }
  });

  it("counts as pending again once a restarted Pi in its terminal answers", async () => {
    const { replica, h } = await exitedHelper();
    try {
      await until(() => pendingOf(h).length === 0);
      replica.finished = false;
      replica.pid = 8;
      replica.status = "working";
      await until(() => pendingOf(h)[0]?.state === "working");
    } finally {
      h.watcher.stopAll();
    }
  });
});

describe("ownership cutover", () => {
  const change = (kind: "gain" | "loss", revision: number): WatchChange => ({
    version: 1,
    kind,
    id: `${kind}-${revision}`,
    requestId: `move-${revision}`,
    recipient: { terminal: "t1", session: "owner" },
    target: {
      terminal: "t9",
      root: "t9",
      session: "replica-session",
      pid: 7,
      name: "fixture",
      status: "done",
    },
    oldOwner: {
      terminal: kind === "loss" ? "t1" : "t2",
      session: kind === "loss" ? "owner" : "old-owner",
    },
    newOwner: {
      terminal: kind === "gain" ? "t1" : "t2",
      session: kind === "gain" ? "owner" : "new-owner",
    },
    revision,
  });

  it("keeps a newer gain alive and restorable when a tame release result arrives late", async () => {
    const reports: OwnershipReport[] = [];
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "",
      listed: true,
      answers: true,
      revision: 6,
      async ownershipReport(args) {
        reports.push(args);
        return { state: "persisted" };
      },
    };
    const h = harness(replica);
    const ctx = sessionContext(h);
    const reply = holdReply(replica, "agent.ownership", "release");
    try {
      h.watcher.restore(ctx);
      expect(h.watcher.applyTransfer(change("gain", 6))).toBe(true);
      const release = h.watcher.tame("t9", "release", "/repo");
      await reply.held;
      expect(replica.ownedBy).toBeNull();
      expect(replica.revision).toBe(7);

      Object.assign(replica, { ownedBy: "owner", revision: 8 });
      expect(h.watcher.applyTransfer({ ...change("gain", 8), oldOwner: null })).toBe(true);
      reply.resume();
      await release;
      expect(h.entries.filter((entry) => entry.customType === REPLICA_CLOSED)).toEqual([]);
      expect(h.watcher.count).toBe(1);

      replica.status = "done";
      answer(replica, "stop after the late release");
      await until(() => reports.length > 0);
      expect(reports[0].revision).toBe(8);
      expect(reports[0].report.content).toContain("stop after the late release");

      replica.status = "working";
      h.watcher.restore(ctx);
      expect(h.watcher.count).toBe(1);
      await until(() => h.service.watchedKey("t9") === "t9");
      replica.status = "done";
      answer(replica, "stop after restoring the gain");
      await until(() => reports.length > 1);
      expect(reports[1].revision).toBe(8);
      expect(reports[1].report.content).toContain("stop after restoring the gain");
    } finally {
      reply.resume();
      h.watcher.dispose();
    }
  });

  it("does not replace a newer gain when a tame claim result arrives late", async () => {
    const reports: OwnershipReport[] = [];
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "",
      listed: true,
      answers: true,
      ownedBy: null,
      revision: 5,
      async ownershipReport(args) {
        reports.push(args);
        return { state: "persisted" };
      },
    };
    const h = harness(replica);
    const reply = holdReply(replica, "agent.ownership", "claim");
    try {
      h.watcher.restore(sessionContext(h));
      const claim = h.watcher.tame("t9", "claim", "/repo");
      await reply.held;
      expect(replica.ownedBy).toBe("owner");
      expect(replica.revision).toBe(6);

      replica.revision = 8;
      expect(h.watcher.applyTransfer(change("loss", 7))).toBe(true);
      const gain = change("gain", 8);
      expect(h.watcher.applyTransfer(gain)).toBe(true);
      reply.resume();
      await claim;
      expect(h.entries.filter((entry) => entry.customType === HELPER_TAMED)).toEqual([]);

      replica.status = "done";
      answer(replica, "stop after the late claim");
      await until(() => reports.length > 0);
      expect(reports[0]).toMatchObject({
        revision: 8,
        report: { details: { name: gain.target.name } },
      });
      expect(reports[0].report.content).toContain("stop after the late claim");
    } finally {
      reply.resume();
      h.watcher.dispose();
    }
  });

  it("does not revive a late tame claim after a newer gain and loss", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "",
      listed: true,
      answers: true,
      ownedBy: null,
      revision: 5,
    };
    const h = harness(replica);
    const ctx = sessionContext(h);
    const reply = holdReply(replica, "agent.ownership", "claim");
    try {
      h.watcher.restore(ctx);
      const claim = h.watcher.tame("t9", "claim", "/repo");
      await reply.held;
      replica.revision = 8;
      expect(h.watcher.applyTransfer(change("gain", 8))).toBe(true);
      Object.assign(replica, { ownedBy: "new-owner", revision: 9 });
      expect(h.watcher.applyTransfer(change("loss", 9))).toBe(true);
      expect(h.watcher.count).toBe(0);
      reply.resume();
      await claim;
      expect(h.entries.filter((entry) => entry.customType === HELPER_TAMED)).toEqual([]);
      h.watcher.restore(ctx);
      expect(h.watcher.count).toBe(0);
    } finally {
      reply.resume();
      h.watcher.dispose();
    }
  });

  it("does not attach a tame watch to a newer App epoch before the gain reaches Pi", async () => {
    const reports: OwnershipReport[] = [];
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "",
      listed: true,
      answers: true,
      ownedBy: null,
      revision: 5,
      async ownershipReport(args) {
        reports.push(args);
        return { state: "persisted" };
      },
    };
    const h = harness(replica);
    const ctx = sessionContext(h);
    const reply = holdReply(replica, "agent.ownership", "claim");
    try {
      h.watcher.restore(ctx);
      const claim = h.watcher.tame("t9", "claim", "/repo");
      await reply.held;
      expect(replica.revision).toBe(6);
      replica.revision = 8;
      replica.status = "done";
      answer(replica, "stop in the newer App epoch");
      reply.resume();
      await claim;
      await until(() => h.watcher.count === 0);
      expect(reports).toEqual([]);

      h.watcher.restore(ctx);
      await until(() => h.watcher.count === 0);
      expect(reports).toEqual([]);

      expect(h.watcher.applyTransfer(change("gain", 8))).toBe(true);
      await until(() => reports.length > 0);
      expect(reports[0].revision).toBe(8);
      expect(reports[0].report.content).toContain("stop in the newer App epoch");
    } finally {
      reply.resume();
      h.watcher.dispose();
    }
  });

  it("does not release a newer App gain when tame started inspecting the old watch", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "",
      listed: true,
      answers: true,
      revision: 6,
    };
    const h = harness(replica);
    const reply = holdReply(replica, "agent.inspect");
    try {
      h.watcher.restore(sessionContext(h));
      expect(h.watcher.applyTransfer(change("gain", 6))).toBe(true);
      const release = h.watcher.tame("t9", "release", "/repo");
      await reply.held;
      replica.revision = 8;
      expect(h.watcher.applyTransfer(change("gain", 8))).toBe(true);
      reply.resume();
      await expect(release).rejects.toMatchObject({ code: "HERDR_STALE_TARGET" });
      expect(
        h.calls.some(({ name, args }) => name === "agent.ownership" && args.action === "release"),
      ).toBe(false);
      expect(h.watcher.count).toBe(1);
    } finally {
      reply.resume();
      h.watcher.dispose();
    }
  });

  it("uses the fenced route even if ownership still looked current when the stop was inspected", async () => {
    const reports: OwnershipReport[] = [];
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "stop-during-move",
      listed: true,
      answers: true,
      revision: 3,
      async ownershipReport(args) {
        reports.push(args);
        replica.ownedBy = "replacement";
        replica.revision = 4;
        return { state: "refused" };
      },
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: replica.terminal, name: "fixture", restored: true }, "/repo");
    try {
      await until(() => reports.length > 0 && h.watcher.count === 0);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        target: { terminal: "t9", root: "t9", session: "replica-session", pid: 7 },
        revision: 3,
        report: { details: { status: "idle" }, wake: true },
      });
      expect(h.sent).toHaveLength(0);
    } finally {
      h.watcher.dispose();
    }
  });

  it("does not resend an already admitted report to a former owner after cutover", async () => {
    const reports: OwnershipReport[] = [];
    const admitted: OwnershipReport[] = [];
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "stop-before-cutover",
      listed: true,
      answers: true,
      revision: 3,
      async ownershipReport(args) {
        reports.push(args);
        if (replica.revision !== args.revision) return { state: "refused" };
        admitted.push(args);
        replica.revision = 4;
        replica.ownedBy = "replacement";
        return { state: "queued" };
      },
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: replica.terminal, name: "fixture", restored: true }, "/repo");
      await until(() => reports.length === 2 && h.watcher.count === 0);
      expect(admitted).toEqual([reports[0]]);
      expect(reports[1]).toEqual(reports[0]);
      expect(h.sent).toHaveLength(0);
    } finally {
      h.watcher.dispose();
    }
  });

  it("keeps an identical waking report ID until its persistence is confirmed", async () => {
    const reports: OwnershipReport[] = [];
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "retained-result",
      listed: true,
      answers: true,
      async ownershipReport(args) {
        reports.push(args);
        if (reports.length === 1) return { state: "deferred" };
        if (reports.length === 2) throw new Error("transport timeout");
        if (reports.length === 3) return { state: "queued" };
        return { state: "persisted" };
      },
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: replica.terminal, name: "fixture", restored: true }, "/repo");
    try {
      await until(() => reports.length >= 4);
      await settle();
      expect(reports).toEqual([reports[0], reports[0], reports[0], reports[0]]);
      expect(h.sent).toHaveLength(0);
    } finally {
      h.watcher.dispose();
    }
  });

  it("carries an admitted baseline into the new owner's catch-up", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "already-reported",
      listed: true,
      answers: true,
      revision: 6,
    };
    const h = harness(replica);
    const entries = () => h.entries.map((entry) => ({ ...entry, type: "custom" }));
    const context = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: entries, getEntries: entries },
    };
    try {
      h.watcher.restore(context as never);
      h.watcher.follow({ terminal: replica.terminal, name: "fixture", restored: true }, "/repo");
      await until(() => h.sent.length === 1);
      const old = change("gain", 6);
      const baseline = h.watcher.transferBaseline({ target: old.target, revision: 6 });
      expect(baseline).toMatch(/^[a-f0-9]{64}$/u);
      const reports: OwnershipReport[] = [];
      replica.ownershipReport = async (args) => {
        reports.push(args);
        return { state: "persisted" };
      };
      h.watcher.applyTransfer(change("loss", 7));
      replica.revision = 8;
      const next = change("gain", 8);
      h.watcher.applyTransfer({ ...next, target: { ...next.target, baseline } });
      await settle();
      expect(reports).toHaveLength(0);
      answer(replica, "new-owner-result");
      await until(() => reports.length > 0);
      expect(reports[0].report.content).toContain("new-owner-result");
    } finally {
      h.watcher.dispose();
    }
  });

  it("replays a checkpoint after old stops are trimmed, including later records and other branches", () => {
    const h = harness({
      terminal: "t9",
      status: "working",
      reply: "",
      listed: false,
      answers: false,
    });
    const launch = {
      id: "launch",
      type: "custom",
      customType: HELPER_TAMED,
      data: { owner: "owner", terminal: "t9", name: "helper" },
    };
    const stop = (id: string, signature: string) => ({
      id,
      type: "custom_message",
      customType: REPLICA_MESSAGE,
      details: { owner: "owner", terminal: "t9", signature, status: "idle", final: false },
    });
    const old = stop("stop1", "first");
    const latest = stop("stop2", "last");
    let entries: object[] = [launch, old, latest];
    let branch = entries;
    const context = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => entries },
    };
    try {
      const state = h.watcher.snapshot(context as never);
      expect(state.replicas).toMatchObject([{ terminal: "t9", after: "last" }]);
      const checkpoint = {
        id: "checkpoint",
        type: "custom",
        customType: "pi-compact:checkpoint",
        data: {
          owner: "herdr",
          version: 1,
          state: { replica: JSON.parse(JSON.stringify(state)) as unknown },
        },
      };
      entries = [launch, checkpoint, stop("stop3", "new")];
      branch = entries;
      expect(h.watcher.snapshot(context as never).replicas).toMatchObject([
        { terminal: "t9", after: "new" },
      ]);
      const repeated = h.watcher.snapshot(context as never);
      const checkpoint2 = {
        ...checkpoint,
        id: "checkpoint2",
        data: {
          ...checkpoint.data,
          state: { replica: JSON.parse(JSON.stringify(repeated)) as unknown },
        },
      };
      entries = [launch, checkpoint, checkpoint2];
      branch = entries;
      expect(h.watcher.snapshot(context as never).replicas).toMatchObject([
        { terminal: "t9", after: "new" },
      ]);
      branch = [launch];
      expect(h.watcher.snapshot(context as never).replicas).toMatchObject([{ terminal: "t9" }]);
      expect(h.watcher.snapshot(context as never).replicas[0].after).toBeUndefined();
      expect(h.calls).toHaveLength(0);
    } finally {
      h.watcher.dispose();
    }
  });

  it("preserves transferred helper reports on another branch after checkpoint trimming", () => {
    const h = harness({
      terminal: "t9",
      status: "working",
      reply: "",
      listed: false,
      answers: false,
    });
    const gain = change("gain", 6);
    const transfer = {
      id: "transfer",
      type: "custom",
      customType: "herdr-ownership-transfer",
      data: gain,
    };
    const stop = {
      id: "stop",
      type: "custom_message",
      customType: REPLICA_MESSAGE,
      details: {
        owner: "owner",
        terminal: "t9",
        signature: "delivered",
        status: "idle",
        final: false,
        ownershipEpoch: { target: gain.target, revision: gain.revision },
      },
    };
    const other = { id: "other", type: "custom", customType: "other" };
    let entries: object[] = [transfer, other, stop];
    let branch: object[] = [transfer, stop];
    const context = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: {
        getBranch: () => branch,
        getEntries: () => entries,
      },
    };
    let handler: (event: unknown) => void = () => {};
    let data: { covers: string[] } | undefined;
    const pi = {
      events: {
        on: (_: string, callback: (event: unknown) => void) => {
          handler = callback;
        },
      },
      appendEntry: (_: string, value: { covers: string[] }) => {
        data = value;
      },
    };
    try {
      branch = [transfer, other];
      const full = h.watcher.snapshot(context as never);
      expect(full.replicas).toMatchObject([{ terminal: "t9", after: "delivered" }]);
      branch = [transfer, stop];
      registerCheckpoint(pi as never, h.watcher);
      handler({ ctx: context });
      if (!data) throw new Error("Checkpoint was not written");
      const covers = data.covers;
      const checkpoint = {
        id: "checkpoint",
        type: "custom",
        customType: "pi-compact:checkpoint",
        data,
      };
      entries = [
        ...entries.filter((entry) => !covers.includes((entry as { id: string }).id)),
        checkpoint,
      ];
      branch = [transfer, other];
      expect(h.watcher.snapshot(context as never)).toEqual(full);
    } finally {
      h.watcher.dispose();
    }
  });

  it("preserves session-wide transfers and parked helpers in checkpoints", () => {
    const h = harness({
      terminal: "t9",
      status: "working",
      reply: "",
      listed: false,
      answers: false,
    });
    const transfer = {
      id: "transfer",
      type: "custom",
      customType: "herdr-ownership-transfer",
      data: change("gain", 6),
    };
    const closed = {
      id: "close",
      type: "custom",
      customType: REPLICA_CLOSED,
      data: { owner: "owner", terminal: "other", parked: { bookmark: "pk-1", name: "parked" } },
    };
    let entries: object[] = [transfer, closed];
    let branch: object[] = [closed];
    const context = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => entries },
    };
    try {
      const state = h.watcher.snapshot(context as never);
      expect(state.transfers).toEqual([change("gain", 6)]);
      expect(state.parked).toEqual([{ terminal: "other", bookmark: "pk-1", name: "parked" }]);
      const checkpoint = {
        id: "checkpoint",
        type: "custom",
        customType: "pi-compact:checkpoint",
        data: { owner: "herdr", version: 1, state: { replica: state } },
      };
      const loss = {
        id: "loss",
        type: "custom",
        customType: "herdr-ownership-transfer",
        data: change("loss", 7),
      };
      entries = [checkpoint, loss];
      branch = [checkpoint];
      const restored = h.watcher.snapshot(context as never);
      expect(restored.replicas).toEqual([]);
      expect(restored.transfers).toEqual([change("gain", 6), change("loss", 7)]);
      expect(restored.parked).toEqual(state.parked);
    } finally {
      h.watcher.dispose();
    }
  });

  it("keeps exact transfer records separate from a peer with the same bare terminal", async () => {
    const replica: Fake = {
      terminal: "peer/t9",
      status: "done",
      reply: "peer-result",
      session: "peer-session",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    const entries = [
      {
        id: "old-helper",
        type: "custom",
        customType: HELPER_TAMED,
        data: { terminal: "peer/t9", owner: "owner", name: "peer helper" },
      },
      {
        id: "local-move",
        type: "custom",
        customType: "herdr-ownership-transfer",
        data: change("gain", 6),
      },
      {
        id: "local-identity",
        type: "custom",
        customType: "herdr-helper-identity",
        data: { terminal: "t9", owner: "owner", pid: 7, session: "replica-session", revision: 6 },
      },
    ];
    const context = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => entries, getEntries: () => entries },
    };
    try {
      h.watcher.restore(context as never);
      await until(() => h.sent.length > 0);
      expect(h.sent[0].details).toMatchObject({ terminal: "peer/t9" });
      expect(h.sent[0].content).toContain("peer-result");
    } finally {
      h.watcher.dispose();
    }
  });

  it("remembers a transferred helper's admitted stop after navigating to another branch", async () => {
    const reports: OwnershipReport[] = [];
    const checkpoints: unknown[] = [];
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "already-reported",
      revision: 6,
      listed: true,
      answers: true,
      async ownershipReport(args) {
        reports.push(args);
        checkpoints.push({
          id: args.id,
          type: "custom_message",
          customType: REPLICA_MESSAGE,
          details: {
            ...args.report.details,
            ownershipEpoch: { target: args.target, revision: args.revision },
          },
        });
        return { state: "persisted" };
      },
    };
    const h = harness(replica);
    const context = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: {
        getBranch: () => [],
        getEntries: () => [
          ...h.entries.map((entry) => ({ ...entry, type: "custom" })),
          ...checkpoints,
        ],
      },
    };
    try {
      h.watcher.restore(context as never);
      expect(h.watcher.applyTransfer(change("gain", 6))).toBe(true);
      await until(() => reports.length > 0);
      await settle();
      h.watcher.restore(context as never);
      await settle();
      expect(reports).toHaveLength(1);
      answer(replica, "next-result");
      await until(() => reports.length === 2);
      expect(reports[1].report.content).toContain("next-result");
    } finally {
      h.watcher.dispose();
    }
  });

  it("registers an exact new epoch synchronously and ignores a late loss across restore", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "after-cutover",
      listed: true,
      answers: true,
      revision: 8,
    };
    const reports: OwnershipReport[] = [];
    replica.ownershipReport = async (args) => {
      reports.push(args);
      return { state: "persisted" };
    };
    const h = harness(replica);
    const context = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: {
        getBranch: () => [], // an App move continues to apply on another session branch
        getEntries: () => h.entries.map((entry) => ({ ...entry, type: "custom" })),
      },
    };
    try {
      h.watcher.restore(context as never);
      const loss = { ...change("loss", 7), superseded: true };
      expect(h.watcher.applyTransfer(change("gain", 6))).toBe(true);
      expect(h.watcher.applyTransfer(loss)).toBe(true);
      expect(h.watcher.count).toBe(0);
      expect(h.watcher.applyTransfer(change("gain", 8))).toBe(true);
      expect(h.service.watchedKey("t9")).toBe("t9");
      expect(h.commands).toHaveLength(0);
      expect(h.watcher.applyTransfer(loss)).toBe(true);
      expect(h.watcher.count).toBe(1);
      h.watcher.restore(context as never);
      await until(() => reports.length > 0);
      expect(reports[0].revision).toBe(8);
      expect(reports[0].report.content).toContain("after-cutover");
      expect(h.sent).toHaveLength(0);
    } finally {
      h.watcher.dispose();
    }
  });
});

describe("replica watcher", () => {
  it("follows a helper through sleep and wake, and reports its next real stop", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "before",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow(
      { terminal: replica.terminal, name: "sleep-fixture", restored: true },
      "/repo",
    );
    try {
      await until(() => h.sent.length === 1);
      expect(h.sent[0].details.status).toBe("idle");
      const slept_at = Date.now();
      Object.assign(replica, { state: "asleep", slept_at });
      await settle();
      expect(h.sent).toHaveLength(1);
      replica.state = "waking";
      await settle();
      expect(h.sent).toHaveLength(1);
      Object.assign(replica, { state: "live", pid: 8 });
      await settle();
      expect(h.sent).toHaveLength(1); // PID replacement alone is not a stop.
      answer(replica, "after-wake-reply");
      await until(() => h.sent.length === 2);
      expect(h.sent[1].details.status).toBe("idle");
      expect(h.sent[1].content).toContain("after-wake-reply");
    } finally {
      h.watcher.stopAll();
    }
  });

  it("reports a failed wake once without abandoning the helper", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "before",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow(
      { terminal: replica.terminal, name: "wake-error-fixture", restored: true },
      "/repo",
    );
    try {
      await until(() => h.sent.length === 1);
      Object.assign(replica, {
        state: "asleep",
        slept_at: Date.now(),
        wake_error: "fixture-wake-error",
      });
      await until(() => h.sent.length === 2);
      expect(h.sent[1].details.status).toBe("asleep");
      expect(h.sent[1].content).toContain("fixture-wake-error");
      await settle();
      expect(h.sent).toHaveLength(2);
      replica.wake_error = null;
      replica.state = "waking";
      await settle();
      expect(h.sent).toHaveLength(2);
      replica.state = "asleep";
      replica.wake_error = "fixture-wake-error";
      await until(() => h.sent.length === 3);
      expect(h.sent[2].content).toContain("fixture-wake-error");
    } finally {
      h.watcher.stopAll();
    }
  });
  it.each([false, true])(
    "distinguishes retained wake failures with no intervening state only when attempt IDs exist (%s)",
    async (withId) => {
      const replica: Fake = {
        terminal: "t9",
        state: "asleep",
        status: "done",
        slept_at: 123,
        wake_error: "same spawn failure",
        wake_attempt_id: withId ? "attempt-a" : undefined,
        reply: "before",
        listed: true,
        answers: true,
        ownedBy: "owner",
      };
      const h = harness(replica);
      const branch: unknown[] = [
        {
          type: "custom",
          customType: HELPER_TAMED,
          data: { terminal: "t9", name: "wake-fixture", owner: "owner" },
        },
      ];
      const ctx = {
        cwd: "/repo",
        ui: { setStatus() {} },
        sessionManager: { getBranch: () => branch, getEntries: () => branch },
      };
      const reconnect = async () => {
        replica.bridgeUnavailable = true;
        await settle();
        replica.bridgeUnavailable = false;
        await settle();
      };
      const reload = () => {
        h.watcher.stopAll();
        h.watcher.restore(ctx as never);
      };
      const persistNotice = (index: number) => {
        expect(h.sent[index].details).toMatchObject({ status: "asleep", final: false });
        expect(h.sent[index].content).toContain("same spawn failure");
        branch.push({
          type: "custom_message",
          customType: REPLICA_MESSAGE,
          details: h.sent[index].details,
        });
      };

      h.watcher.restore(ctx as never);
      try {
        await until(() => h.sent.length === 1);
        persistNotice(0);
        reload();
        await reconnect();
        expect(h.sent).toHaveLength(1);

        // No "waking" or error-free snapshot reached this follower.
        replica.wake_attempt_id = withId ? "attempt-b" : undefined;
        if (withId) {
          await until(() => h.sent.length === 2);
          persistNotice(1);
        }
        reload();
        await reconnect();
        expect(h.sent).toHaveLength(withId ? 2 : 1);
        if (withId) {
          replica.ownedBy = "other";
          replica.revision = 1;
          replica.wake_attempt_id = "attempt-c";
          await until(() => h.watcher.count === 0);
          expect(h.sent).toHaveLength(2);
        }
      } finally {
        h.watcher.stopAll();
      }
    },
  );

  it("recovers the current owner's live helpers with their status and pending verdict", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
      pending: [
        {
          kind: "shell",
          summary: "shell:worker-fixture",
          state: "running",
          wakes: true,
          startedAt: 0,
        },
      ],
    };
    const h = harness(replica);
    h.watcher.follow(
      { terminal: "t9", name: "helper-nine", kind: "subagent", restored: true },
      "/repo",
    );
    const providers: { id: string; list(sessionId: string): Promise<string[]> }[] = [];
    h.listeners.get("agent-ide:recovery-providers")?.({
      provide: (provider: (typeof providers)[number]) => providers.push(provider),
    });
    expect(providers).toHaveLength(1);
    const lines = await providers[0].list("owner");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("herdr:t9");
    expect(lines[0]).toContain("helper-nine");
    expect(lines[0]).toContain("working");
    expect(lines[0]).toContain("shell:worker-fixture");
    expect(await h.watcher.recoveryItems("other")).toEqual([]);
    h.watcher.stopAll();
  });

  it("recovers a helper when inspection and ownership checks take over two seconds", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "slow-helper", restored: true }, "/repo");
    const inspect = h.service.inspect.bind(h.service);
    h.service.inspect = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 2200));
      return inspect(...args);
    };
    try {
      const lines = await h.watcher.recoveryItems("owner");
      expect(lines[0]).toContain("slow-helper");
      expect(lines[0]).toContain("herdr:t9");
    } finally {
      h.watcher.stopAll();
    }
  }, 5000);
  it("reports when a followed helper cannot be inspected", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: false,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "helper-nine", restored: true }, "/repo");
    const lines = await h.watcher.recoveryItems("owner");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("herdr:");
    h.watcher.stopAll();
  });

  it("does not disclose helpers whose ownership has changed", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "helper-nine", restored: true }, "/repo");
    replica.ownedBy = "someone-else";
    expect(await h.watcher.recoveryItems("owner")).toEqual([]);
    h.watcher.stopAll();
  });
  it("keeps a user-aborted helper silent until it works and stops again", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "partial",
      listed: true,
      answers: true,
    };
    const h = harness(replica, "owner", async () => 3000, 30);
    h.watcher.follow({ terminal: "t9", name: "helper", restored: true }, "/repo");
    try {
      await settle();
      replica.status = "idle";
      replica.aborted = true;
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(h.sent).toHaveLength(0);
      replica.status = "working";
      replica.aborted = false;
      await settle();
      answer(replica, "finished");
      replica.status = "idle";
      await until(() => h.sent.length > 0);
      expect(h.sent[0].details.status).toBe("idle");
    } finally {
      h.watcher.stopAll();
    }
  });

  it.each([false, true])(
    "observes three levels when the idle owner has an unrelated wake source: %s",
    async (liveWake) => {
      const helper: Fake = {
        terminal: "t10",
        status: "working",
        reply: "helper result",
        listed: true,
        answers: true,
        pending: [],
      };
      const ownerWatcher = harness(helper, "owner-session", async () => 3000, 100);
      const shellStartedAt = Date.now() - 10_000;
      const pending = () => {
        const items: NonNullable<Fake["pending"]> = [];
        ownerWatcher.listeners.get("agent:pending-work")?.({
          version: 1,
          add: (item: NonNullable<Fake["pending"]>[number]) => items.push(item),
        });
        if (liveWake)
          items.push({
            kind: "shell",
            summary: "background job",
            state: "running",
            wakes: true,
            startedAt: shellStartedAt,
          });
        return items;
      };
      const owner: Fake = {
        terminal: "t9",
        status: "working",
        reply: "owner waiting",
        listed: true,
        answers: true,
        pendingSnapshot: pending,
      };
      const topWatcher = harness(owner, "top-session", async () => 3000, 100);
      try {
        ownerWatcher.watcher.follow(
          { terminal: "t10", name: "stuck-helper", restored: false },
          "/repo",
        );
        topWatcher.watcher.follow({ terminal: "t9", name: "idle-owner", restored: false }, "/repo");
        await settle();
        helper.status = "done";
        answer(helper, "helper result");
        await until(() => ownerWatcher.sent.length >= 1 && pending()[0]?.wakes === false);
        owner.status = "done";
        answer(owner, "owner waiting");
        await until(
          () => topWatcher.sent.length >= (liveWake ? 1 : 2) && ownerWatcher.sent.length >= 2,
        );
        const [stop, reminder] = topWatcher.sent;
        expect(stop.details.reminded).toBe(false);
        if (liveWake) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          expect(topWatcher.sent).toHaveLength(1);
        } else expect(reminder.details.reminded).toBe(true);
        expect(stop.options).toEqual(
          liveWake ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "steer" },
        );
        if (!liveWake) expect(reminder.options).toEqual({ triggerTurn: true, deliverAs: "steer" });
        expect(stop.content).toContain("idle-owner");
        const helperLine = stop.content.split("\n").find((line) => line.includes("stuck-helper"));
        expect(helperLine).toContain("herdr:t10");
        expect(helperLine).toMatch(/\d+\s*(?:s|m|seconds?|minutes?)\b/u);
        if (!liveWake) expect(reminder.content).toContain("herdr:t9");
        expect(ownerWatcher.sent[1].details.reminded).toBe(true);
        await settle();
        expect(topWatcher.sent).toHaveLength(liveWake ? 1 : 2);
      } finally {
        topWatcher.watcher.stopAll();
        ownerWatcher.watcher.stopAll();
      }
    },
  );

  it("does not redeliver an idle manager as its sleeping helper ages, but reports real changes", async () => {
    let now = 1_000_000_000_000;
    const child = {
      kind: "subagent",
      name: "sleeper",
      startedAt: now - 60_000,
      status: "asleep",
      statusSince: now - 30_000,
      wakes: false,
    };
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "result",
      listed: true,
      answers: true,
      pendingSnapshot: () => {
        const clock = vi.spyOn(Date, "now").mockReturnValue(now);
        try {
          return [helperPendingItem(child, "herdr:t10")];
        } finally {
          clock.mockRestore();
        }
      },
    };
    const h = harness(replica, "owner", async () => 3000, 30);
    try {
      h.watcher.follow({ terminal: "t9", name: "manager", restored: false }, "/repo");
      await settle();
      replica.status = "done";
      answer(replica, "first-result");
      await until(() => h.sent.length >= 2);
      for (let minute = 0; minute < 5; minute++) {
        now += 60_000;
        await settle();
      }
      expect(h.sent).toHaveLength(2);
      expect(h.sent.filter((message) => !message.details.reminded)).toHaveLength(1);
      child.status = "idle";
      child.statusSince = now;
      await until(() => h.sent.length >= 3);
      expect(h.sent[2].details.reminded).toBe(false);
      replica.status = "working";
      await settle();
      answer(replica, "second-result");
      replica.status = "done";
      await until(() => h.sent.some((message) => message.content.includes("second-result")));
    } finally {
      h.watcher.stopAll();
    }
  });

  it("reminds once per idle stretch and again after the helper works", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "result",
      listed: true,
      answers: true,
    };
    const h = harness(replica, "owner", async () => 3000, 30);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await settle();
      replica.status = "done";
      answer(replica, "first-result");
      await until(() => h.sent.length === 2);
      expect(h.sent[0].details.reminded).toBe(false);
      expect(h.sent[1].details.reminded).toBe(true);
      expectOneLineReminder(h.sent[1].content, "first-result");
      await settle();
      expect(h.sent).toHaveLength(2);
      replica.status = "working";
      await settle();
      replica.status = "done";
      answer(replica, "second-result");
      await until(() => h.sent.length === 4);
      expect(h.sent[3].details.reminded).toBe(true);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("restores the idle timer and does not repeat a delivered reminder", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "restored-result",
      listed: true,
      answers: true,
    };
    const h = harness(replica, "owner", async () => 3000, 150);
    const branch: unknown[] = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "replicate",
          isError: false,
          details: { terminal: "t9", name: "r", owner: "owner", since: 0 },
        },
      },
    ];
    const ctx = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    };
    const saveLast = () =>
      branch.push({
        type: "custom_message",
        customType: REPLICA_MESSAGE,
        details: h.sent[h.sent.length - 1].details,
      });
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await until(() => h.sent.length === 1);
      saveLast();
      h.watcher.stopAll();
      h.watcher.restore(ctx as never);
      await until(() => h.sent.length === 2);
      expect(h.sent[1].details.reminded).toBe(true);
      expectOneLineReminder(h.sent[1].content, "restored-result");
      saveLast();
      h.watcher.stopAll();
      h.watcher.restore(ctx as never);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(h.sent).toHaveLength(2);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("retires a restored follow when its local terminal is confirmed absent", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "herdr-gone-"));
    const endpoint =
      process.platform === "win32"
        ? `\\\\.\\pipe\\herdr-gone-${path.basename(dir)}`
        : path.join(dir, "core.sock");
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", (bytes) => {
        const request = JSON.parse(bytes.toString()) as { params: { terminal?: string } };
        const reply = request.params.terminal
          ? { jsonrpc: "2.0", id: 1, error: { code: -32000, data: { kind: "not_found" } } }
          : { jsonrpc: "2.0", id: 1, result: { seq: 1, terminals: [] } };
        socket.write(`${JSON.stringify(reply)}\n`);
      });
    });
    server.listen(endpoint);
    await once(server, "listening");
    const replica: Fake = {
      terminal: "local/t9",
      status: "working",
      reply: "",
      listed: false,
      answers: false,
    };
    const h = harness(replica, "owner", undefined, 300_000, [replica], endpoint);
    try {
      h.watcher.follow(
        {
          terminal: replica.terminal,
          name: "r",
          restored: true,
          identity: { pid: 7, session: "replica-session" },
          revision: 0,
        },
        "/repo",
      );
      await until(() => h.watcher.count === 0, 500);
      const items: unknown[] = [];
      h.listeners.get("agent:pending-work")?.({
        version: 1,
        add: (item: unknown) => items.push(item),
      });
      expect(items).toEqual([]);
      expect(
        h.entries.some(
          (entry) =>
            entry.customType === REPLICA_CLOSED &&
            (entry.data as { terminal?: string }).terminal === replica.terminal,
        ),
      ).toBe(true);
      const closed = h.entries.find((entry) => entry.customType === REPLICA_CLOSED);
      if (!closed) throw new Error("Missing close record");
      const launch = {
        id: "launch",
        type: "custom",
        customType: HELPER_TAMED,
        data: { owner: "owner", terminal: replica.terminal, name: "r" },
      };
      const close = { ...closed, id: "close", type: "custom" };
      let entries: object[] = [launch, close];
      const context = {
        cwd: "/repo",
        ui: { setStatus() {} },
        sessionManager: { getBranch: () => entries, getEntries: () => entries },
      };
      let checkpointData: unknown;
      registerCheckpoint(
        {
          events: {
            on: (_name: string, handler: (request: unknown) => void) =>
              handler({ ctx: context, archivesOtherBranches: true }),
          },
          appendEntry: (_type: string, data: unknown) => {
            checkpointData = data;
          },
        } as never,
        h.watcher,
      );
      expect(checkpointData).toMatchObject({ covers: ["close"] });
      entries = [
        launch,
        {
          id: "checkpoint",
          type: "custom",
          customType: "pi-compact:checkpoint",
          data: checkpointData,
        },
      ];
      h.watcher.restore(context as never);
      expect(h.watcher.count).toBe(0);
      expect(h.watcher.snapshot(context as never).replicas).toEqual([]);
    } finally {
      h.watcher.dispose();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["present", "routed", "unsupported"] as const)(
    "keeps a follow when absence is not confirmed: %s",
    async (state) => {
      const dir = await mkdtemp(path.join(tmpdir(), "herdr-uncertain-"));
      const endpoint =
        process.platform === "win32"
          ? `\\\\.\\pipe\\herdr-uncertain-${path.basename(dir)}`
          : path.join(dir, "core.sock");
      const sockets = new Set<Socket>();
      const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        socket.once("data", () =>
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { seq: 1, terminals: state === "present" ? [{ address: "t9", state: "live" }] : [] } })}\n`,
          ),
        );
      });
      server.listen(endpoint);
      await once(server, "listening");
      const replica: Fake = {
        terminal: "local/t9",
        status: "working",
        reply: "",
        listed: false,
        answers: false,
        ...(state === "routed" && { route: { root: "local/t9", moved: true } }),
        ...(state === "unsupported" && { locateUnsupported: true }),
      };
      const h = harness(replica, "owner", undefined, 300_000, [replica], endpoint);
      try {
        h.watcher.follow(
          {
            terminal: replica.terminal,
            name: "r",
            restored: true,
            identity: { pid: 7, session: "replica-session" },
            revision: 0,
          },
          "/repo",
        );
        await until(() => h.calls.some((call) => call.name === "agent.helper-locate"));
        await settle();
        expect(h.watcher.count).toBe(1);
        expect(h.entries.some((entry) => entry.customType === REPLICA_CLOSED)).toBe(false);
      } finally {
        h.watcher.dispose();
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("publishes the age since the helper's last status change, not since its launch", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "result",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    const items = () => {
      const found: {
        state: string;
        summary: string;
        startedAt: number;
        paneHandoff?: string;
      }[] = [];
      h.listeners.get("agent:pending-work")?.({
        version: 1,
        add: (item: never) => found.push(item),
      });
      return found;
    };
    try {
      const launched = Date.now() - 105 * 60_000;
      h.watcher.follow({ terminal: "t9", name: "r", since: launched, restored: false }, "/repo");
      await settle();
      Object.assign(replica, { status: "done" });
      answer(replica, "stopped-result");
      await until(() => h.sent.length === 1);
      const [item] = items();
      expect(item.state).toBe("idle");
      expect(item.paneHandoff).toBe("restore-from-session");
      expect(item.summary).toContain(new Date(launched).toISOString());
      // The stop just happened, minutes after nothing: the item's age is far below the launch age.
      expect(Date.now() - item.startedAt).toBeLessThan(60_000);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("delivers a stop with a pending wake source quietly and wakes the owner on the next stop that needs it", async () => {
    const shell = {
      kind: "shell",
      summary: "shell:ci-watch",
      state: "running",
      wakes: true,
      startedAt: Date.now(),
    };
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "result",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await settle();
      Object.assign(replica, { status: "done", pending: [shell] });
      answer(replica, "waiting-for-ci");
      await until(() => h.sent.length === 1);
      expect(h.sent[0].options).toEqual({ triggerTurn: false });
      expect(h.sent[0].details).toMatchObject({ status: "idle", quiet: true });
      expect(h.sent[0].content).toContain("waiting-for-ci");

      Object.assign(replica, { pending: [{ ...shell, state: "finished", wakes: false }] });
      answer(replica, "final-result");
      await until(() => h.sent.length === 2);
      expect(h.sent[1].options).toEqual({ triggerTurn: true, deliverAs: "steer" });
      expect(h.sent[1].details.quiet).toBeUndefined();
      expect(h.sent[1].content).toContain("final-result");
    } finally {
      h.watcher.stopAll();
    }
  });

  it("states a stop notice's address and pending work once", async () => {
    const startedAt = Date.now() - 31 * 60_000;
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "result",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await settle();
      Object.assign(replica, {
        status: "done",
        pending: [
          { kind: "shell", summary: "shell:ci-watch", state: "running", wakes: true, startedAt },
        ],
      });
      answer(replica, "waiting-for-ci");
      await until(() => h.sent.length === 1);
      const body = /^<hc from="t9 r">([\s\S]*)<\/hc>$/u.exec(h.sent[0].content)?.[1] ?? "";
      const lines = body.split("\n");
      expect(lines[0]).toContain("herdr:t9");
      expect(lines[0]).not.toContain("shell:ci-watch");
      expect(lines.filter((line) => line.includes("shell:ci-watch"))).toHaveLength(1);
      expect(lines.slice(1)).not.toContain("herdr:t9");
      expect(body).not.toContain(new Date(startedAt).toISOString().slice(0, 10));
    } finally {
      h.watcher.stopAll();
    }
  });

  it("wakes the owner once for a new error and keeps the same error quiet later", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "result",
      listed: true,
      answers: true,
      pending: [
        { kind: "shell", summary: "shell:ci", state: "running", wakes: true, startedAt: 1 },
      ],
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await settle();
      Object.assign(replica, { status: "done", lastError: "edit-failed-fixture" });
      answer(replica, "recovered; CI runs");
      await until(() => h.sent.length === 1);
      expect(h.sent[0].options).toEqual({ triggerTurn: true, deliverAs: "steer" });
      expect(h.sent[0].details.error).toEqual(expect.any(String));
      expect(h.sent[0].content).toContain("edit-failed-fixture");

      answer(replica, "still waiting for CI");
      await until(() => h.sent.length === 2);
      expect(h.sent[1].options).toEqual({ triggerTurn: false });
      expect(h.sent[1].details).toMatchObject({ quiet: true, error: h.sent[0].details.error });
      // The parent already has the error, and the helper replied after it.
      expect(h.sent[1].content).not.toContain("edit-failed-fixture");
    } finally {
      h.watcher.stopAll();
    }
  });

  it.each([
    { restored: true, quiet: true },
    { restored: false, quiet: false },
  ])(
    "after a reload, keeps a known error quiet only when its notice recorded the error (recorded: $restored)",
    async ({ restored, quiet }) => {
      const replica: Fake = {
        terminal: "t9",
        status: "done",
        reply: "still waiting",
        at: new Date().toISOString(),
        listed: true,
        answers: true,
        ownedBy: "owner",
        lastError: "edit-failed-fixture",
        pending: [
          { kind: "shell", summary: "shell:ci", state: "running", wakes: true, startedAt: 1 },
        ],
      };
      const h = harness(replica);
      const first = harness({ ...replica });
      first.watcher.follow({ terminal: "t9", name: "r", restored: true }, "/repo");
      await until(() => first.sent.length === 1);
      first.watcher.stopAll();
      const branch: unknown[] = [
        {
          type: "custom",
          customType: HELPER_TAMED,
          data: { terminal: "t9", name: "r", owner: "owner" },
        },
        {
          type: "custom_message",
          customType: REPLICA_MESSAGE,
          details: { ...first.sent[0].details, signature: undefined },
        },
      ];
      if (!restored) delete (branch[1] as { details: { error?: string } }).details.error;
      const ctx = {
        cwd: "/repo",
        ui: { setStatus() {} },
        sessionManager: { getBranch: () => branch, getEntries: () => branch },
      };
      h.watcher.restore(ctx as never);
      try {
        await until(() => h.sent.length === 1);
        expect(h.sent[0].details.quiet ?? false).toBe(quiet);
      } finally {
        h.watcher.stopAll();
      }
    },
  );

  it("does not remind when the helper waits for the user", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "result",
      listed: true,
      answers: true,
    };
    const h = harness(replica, "owner", async () => 3000, 20);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await settle();
      replica.status = "blocked";
      replica.pendingQuestion = "fixture-question";
      await until(() => h.sent.length === 1);
      await settle();
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0].details.status).toBe("waiting");
    } finally {
      h.watcher.stopAll();
    }
  });
  it.each([
    { delay: 20, count: 2 },
    { delay: 0, count: 1 },
  ])("handles an error stop with reminder delay $delay", async ({ delay, count }) => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "result",
      listed: true,
      answers: true,
    };
    const h = harness(replica, "owner", async () => 3000, delay);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await settle();
      replica.status = "error";
      replica.failed = true;
      await until(() => h.sent.length === count);
      await settle();
      expect(h.sent).toHaveLength(count);
      expect(h.sent[0].details.status).toBe("error");
      if (delay) expect(h.sent[1].details.reminded).toBe(true);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("claims a free agent, receives its result, and releases it without removing it", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "",
      listed: true,
      answers: true,
      ownedBy: null,
    };
    const h = harness(replica);
    try {
      await h.watcher.tame("herdr:t9", "claim", "/repo");
      expect(replica.ownedBy).toBe("owner");
      expect(h.watcher.count).toBe(1);
      expect(h.entries.some((e) => e.customType === HELPER_TAMED)).toBe(true);
      await settle();
      replica.status = "done";
      answer(replica, "checked-fixture-result");
      await until(() => h.sent.length > 0);
      expect(h.sent[0].details).toMatchObject({ terminal: "t9", status: "idle", final: false });
      expect(h.sent[0].content).toContain("checked-fixture-result");
      await h.watcher.tame("herdr:t9", "release", "/repo");
      expect(replica.ownedBy).toBeNull();
      expect(h.watcher.count).toBe(0);
      expect(h.entries.some((e) => e.customType === REPLICA_CLOSED)).toBe(true);
      expect(h.commands).not.toContain("agent.remove");
    } finally {
      h.watcher.stopAll();
    }
  });

  it("keeps following an owned helper when release fails", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
      ownedBy: null,
    };
    const h = harness(replica);
    await h.watcher.tame("t9", "claim", "/repo");
    await settle();
    replica.releaseFails = true;
    await expect(h.watcher.tame("t9", "release", "/repo")).rejects.toBeInstanceOf(Error);
    expect(replica.ownedBy).toBe("owner");
    expect(h.watcher.count).toBe(1);
    expect(h.entries.some((entry) => entry.customType === REPLICA_CLOSED)).toBe(false);
    replica.status = "done";
    answer(replica, "finished-result");
    await until(() => h.sent.length > 0);
    expect(h.sent[0].content).toContain("finished-result");
    h.watcher.stopAll();
  });

  it("retries a temporary ownership read failure while starting a watcher", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
      ownershipReadFailures: 1,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    replica.status = "done";
    answer(replica, "finished-result");
    await until(() => h.sent.length > 0);
    expect(h.sent[0].content).toContain("finished-result");
    h.watcher.stopAll();
  });

  it("delivers a stop after temporary ownership read failures", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    replica.ownershipReadFailures = 2;
    replica.status = "done";
    answer(replica, "finished-result");
    await until(() => h.sent.some((item) => item.content.includes("finished-result")));
    expect(h.watcher.count).toBe(1);
    h.watcher.stopAll();
  });

  it("removes implicit write authority when a helper is released", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
      ownedBy: null,
    };
    const h = harness(replica);
    await h.watcher.tame("t9", "claim", "/repo");
    await settle();
    await h.service.send("herdr:t9", "before");
    await h.watcher.tame("t9", "release", "/repo");
    await expect(h.service.send("herdr:t9", "after")).rejects.toMatchObject({
      code: "HERDR_READ_FIRST",
    });
  });

  it("restores a tamed agent and remembers release through an alternate address", async () => {
    const h = harness({
      terminal: "host/t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    });
    const branch: unknown[] = [
      {
        type: "custom",
        customType: "herdr-helper-tamed",
        data: { terminal: "host/t9", owner: "owner", name: "r" },
      },
      { type: "custom", customType: REPLICA_CLOSED, data: { terminal: "t9", owner: "owner" } },
    ];
    const ctx = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    };
    h.watcher.restore(ctx as never);
    expect(h.watcher.count).toBe(0);
    branch.push({
      type: "custom",
      customType: "herdr-helper-tamed",
      data: { terminal: "t9", owner: "owner", name: "r" },
    });
    h.watcher.restore(ctx as never);
    expect(h.watcher.count).toBe(1);
    h.watcher.stopAll();
  });

  it("shows ownership without changing it", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
      ownedBy: "other",
    };
    const h = harness(replica);
    expect(await h.watcher.tame("t9", "status", "/repo")).toMatchObject({ status: "other" });
    replica.ownedBy = null;
    expect(await h.watcher.tame("t9", "status", "/repo")).toMatchObject({ status: "free" });
    expect(h.watcher.count).toBe(0);
  });

  it("does not follow or steal an agent owned by another session", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
      ownedBy: "other",
    };
    const h = harness(replica);
    await expect(h.watcher.tame("herdr:t9", "claim", "/repo")).rejects.toMatchObject({
      code: "HERDR_OWNERSHIP_BUSY",
    });
    expect(h.watcher.count).toBe(0);
    expect(replica.ownedBy).toBe("other");
  });
  it("stops without disclosing results after ownership changes", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    replica.ownedBy = "other";
    replica.revision = 1;
    replica.status = "done";
    answer(replica, "private-result");
    await settle();
    expect(h.sent).toHaveLength(0);
    expect(h.watcher.count).toBe(0);
  });
  it("rejects a stop from a previous ownership revision even after reacquisition", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await until(() => h.entries.some((item) => item.customType === "herdr-helper-identity"));
    replica.revision = 2;
    replica.status = "done";
    answer(replica, "old-stop");
    await until(() => h.watcher.count === 0);
    expect(h.sent).toHaveLength(0);
    expect(h.watcher.count).toBe(0);
  });

  it("reports every new stop once, lets the original steer without a read, and reports the exit", async () => {
    // The copied conversation starts with the original's last reply.
    const replica: Fake = {
      terminal: "laptop/t9",
      status: "done",
      reply: "original-reply",
      listed: false,
      answers: false,
    };
    const h = harness(replica);
    h.watcher.follow(
      { terminal: "laptop/t9", name: "check-auth", since: Date.now(), restored: false },
      "/repo",
    );
    expect(h.watcher.count).toBe(1);
    await settle();
    replica.listed = true;
    await settle();
    replica.answers = true;
    await settle();
    // Idle at startup with the inherited reply: nothing to report yet.
    expect(h.sent).toHaveLength(0);
    replica.status = "working";
    await settle();
    replica.status = "done";
    answer(replica, "first-result");
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("herdr:laptop/t9");
    expect(h.sent[0].content).toContain("first-result");
    expect(h.sent[0].details).toMatchObject({
      terminal: "laptop/t9",
      name: "check-auth",
      owner: "owner",
      status: "idle",
      final: false,
    });
    expect(h.sent[0].options).toEqual({ triggerTurn: true, deliverAs: "steer" });
    await settle();
    expect(h.sent).toHaveLength(1);

    await h.service.send("herdr:laptop/t9", "Also check the logout path.");
    answer(replica, "second-result");
    await until(() => h.sent.length === 2);
    expect(h.sent[1].content).toContain("second-result");

    replica.status = "exited";
    replica.answers = false;
    await until(() => h.sent.length === 3);
    expect(h.sent[2].content).toContain("herdr:laptop/t9");
    expect(h.sent[2].details).toMatchObject({ status: "exited", final: false });
    expect(h.watcher.count).toBe(1);
    h.watcher.stopAll();
  });

  it("reports a replica that is already working at its first stop", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "original-reply",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", since: Date.now(), restored: false }, "/repo");
    await settle();
    replica.status = "done";
    await until(() => h.sent.length === 1);
    // An unchanged reply still reports the stop: the replica may have finished with the same words.
    expect(h.sent[0].details.status).toBe("idle");
  });

  it("reports a replica that already finished before the first inspection", async () => {
    const since = Date.now();
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "x",
      listed: true,
      answers: true,
    };
    answer(replica, "done-quickly");
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", since, restored: false }, "/repo");
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("done-quickly");
    h.watcher.stopAll();
  });

  it("continues following after the helper exits and resumes its session", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "old",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    replica.status = "exited";
    replica.answers = false;
    await until(() => h.sent.length === 1);
    expect(h.sent[0].details).toMatchObject({ status: "exited", final: false });
    replica.pid = 8;
    replica.status = "working";
    replica.answers = true;
    await settle();
    replica.status = "done";
    answer(replica, "resumed-result");
    await until(() => h.sent.length === 2);
    expect(h.sent[1].content).toContain("resumed-result");
    h.watcher.stopAll();
  });

  it("does not repeat a delivered stop when only the helper PID changes", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "result",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await until(() => h.sent.length === 1);
    replica.pid = 8;
    await settle();
    expect(h.sent).toHaveLength(1);
    replica.status = "working";
    await settle();
    replica.status = "done";
    answer(replica, "new-result");
    await until(() => h.sent.length === 2);
    expect(h.sent[1].content).toContain("new-result");
    h.watcher.stopAll();
  });

  it("continues following when the Herdr bridge temporarily disappears", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "old",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    replica.bridgeUnavailable = true;
    await settle();
    replica.bridgeUnavailable = false;
    await settle();
    replica.status = "done";
    answer(replica, "after-bridge-reconnect");
    await until(() => h.sent.some((item) => item.content.includes("after-bridge-reconnect")));
    expect(h.sent.some((item) => item.details.status === "failed")).toBe(false);
    h.watcher.stopAll();
  });

  it("keeps following when listing fails while a helper reconnects", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "old",
      listed: true,
      answers: true,
      failMissingListAt: 3,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    replica.listed = false;
    await until(() => (replica.missingListCalls ?? 0) >= 3);
    await settle();
    replica.listed = true;
    replica.status = "done";
    answer(replica, "after-list-reconnect");
    await until(() => h.sent.some((item) => item.content.includes("after-list-reconnect")));
    expect(h.sent.some((item) => item.details.status === "failed")).toBe(false);
    h.watcher.stopAll();
  });

  it("waits through a temporarily missing helper and reports its next stop", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "old",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    replica.listed = false;
    await settle();
    expect(h.sent).toHaveLength(0);
    replica.listed = true;
    replica.pid = 8;
    replica.status = "done";
    answer(replica, "after-reconnect");
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("after-reconnect");
    h.watcher.stopAll();
  });

  it("does not report a replacement session after the child restarts", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "old",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    replica.pid = 8;
    replica.session = "different-session";
    replica.status = "done";
    answer(replica, "private-replacement");
    await until(() => h.watcher.count === 0);
    expect(h.sent).toHaveLength(0);
  });

  it("keeps a restored follow while its machine is absent", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "old",
      listed: false,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow(
      {
        terminal: "t9",
        name: "r",
        restored: true,
        identity: { pid: 7, session: "replica-session" },
        revision: 0,
      },
      "/repo",
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(h.sent).toHaveLength(0);
    expect(h.watcher.count).toBe(1);
    replica.pid = 8;
    replica.status = "done";
    replica.listed = true;
    answer(replica, "returned");
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("returned");
    h.watcher.stopAll();
  });

  it("restores a helper after an older final exit notice", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "after-exit",
      listed: true,
      answers: true,
      pid: 8,
    };
    const h = harness(replica);
    const branch = [
      {
        type: "custom",
        customType: "herdr-helper-tamed",
        data: { terminal: "t9", name: "r", owner: "owner" },
      },
      {
        type: "custom",
        customType: "herdr-helper-identity",
        data: { terminal: "t9", owner: "owner", pid: 7, session: "replica-session", revision: 0 },
      },
      {
        type: "custom_message",
        customType: REPLICA_MESSAGE,
        details: {
          terminal: "t9",
          owner: "owner",
          status: "exited",
          final: true,
          signature: JSON.stringify([["t9", "gone"]]),
        },
      },
    ];
    h.watcher.restore({
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    } as never);
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("after-exit");
    h.watcher.stopAll();
  });

  it("restores a helper whose process restarted in the same session", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "new-result",
      listed: true,
      answers: true,
      pid: 8,
    };
    const h = harness(replica);
    const branch = [
      {
        type: "custom",
        customType: "herdr-helper-tamed",
        data: { terminal: "t9", name: "r", owner: "owner" },
      },
      {
        type: "custom",
        customType: "herdr-helper-identity",
        data: { terminal: "t9", owner: "owner", pid: 7, session: "replica-session", revision: 0 },
      },
    ];
    h.watcher.restore({
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    } as never);
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("new-result");
    h.watcher.stopAll();
  });

  it("continues following an owned helper restarted in the same session", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "old",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    replica.pid = 8;
    replica.status = "done";
    answer(replica, "after-restart");
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("after-restart");
    expect(h.sent[0].details.final).toBe(false);
    h.watcher.stopAll();
  });

  it("stops quietly when the original closes the replica and remembers it", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await settle();
    await h.service.remove("herdr:t9");
    h.watcher.closed("t9");
    replica.listed = false;
    await settle();
    expect(h.sent).toHaveLength(0);
    expect(h.watcher.count).toBe(0);
    expect(h.entries).toEqual([
      {
        customType: "herdr-helper-identity",
        data: { terminal: "t9", owner: "owner", pid: 7, session: "replica-session", revision: 0 },
      },
      { customType: REPLICA_CLOSED, data: { terminal: "t9", owner: "owner" } },
    ]);
    expect(h.commands).toContain("agent.remove");
  });

  it("steers and closes a replica by its bare address without a read and stops following it", async () => {
    const replica: Fake = {
      terminal: "laptop/t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "laptop/t9", name: "r", restored: false }, "/repo");
    await settle();
    await h.service.send("herdr:t9", "Also check logout.");
    await h.service.remove("herdr:t9");
    h.watcher.closed("t9");
    replica.listed = false;
    await settle();
    expect(h.sent).toHaveLength(0);
    expect(h.entries).toEqual([
      {
        customType: "herdr-helper-identity",
        data: {
          terminal: "laptop/t9",
          owner: "owner",
          pid: 7,
          session: "replica-session",
          revision: 0,
        },
      },
      { customType: REPLICA_CLOSED, data: { terminal: "laptop/t9", owner: "owner" } },
    ]);
  });

  it("fences an inspection timeout with the listed identity and keeps watching for recovery", async () => {
    const reports: OwnershipReport[] = [];
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      revision: 3,
      pid: 43,
      session: "delayed-pi",
      reply: "not-ready-result",
      listed: true,
      answers: false,
      requireExpected: true,
      async ownershipReport(args) {
        reports.push(args);
        return { state: args.target.session === "delayed-pi" ? "persisted" : "deferred" };
      },
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "delayed-helper", restored: false }, "/repo");
      await until(() => reports.length > 0);
      expect(reports[0]).toMatchObject({
        target: { terminal: "t9", root: "t9", pid: 43, session: "delayed-pi" },
        revision: 3,
        report: { details: { status: "failed", final: false } },
      });
      expect(reports[0].report.content).not.toContain("not-ready-result");
      replica.answers = true;
      replica.status = "done";
      answer(replica, "recovered-result");
      await until(() => reports.length === 2);
      expect(reports[1].report.content).toContain("recovered-result");
      expect(h.sent).toHaveLength(0);
    } finally {
      h.watcher.dispose();
    }
  });

  it("refreshes a deferred startup hint once the exact helper publishes a session", async () => {
    const reports: OwnershipReport[] = [];
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      pid: 43,
      session: "delayed-pi",
      reply: "not-ready-result",
      listed: false,
      answers: false,
      requireExpected: true,
      async ownershipReport(args) {
        reports.push(args);
        if (args.target.session === null) {
          replica.listed = true;
          return { state: "deferred" };
        }
        return { state: "persisted" };
      },
    };
    const h = harness(replica);
    try {
      h.watcher.follow(
        { terminal: "t9", name: "delayed-helper", since: Date.now(), restored: false },
        "/repo",
      );
      await until(() => reports.length > 1);
      expect(reports[0]).toMatchObject({
        target: { terminal: "t9", root: "t9", pid: null, session: null },
        revision: 0,
        report: { details: { reason: "startup-timeout", final: false }, wake: true },
      });
      expect(reports[1]).toMatchObject({
        id: reports[0].id,
        target: { terminal: "t9", pid: 43, session: "delayed-pi" },
      });
      expect(h.sent).toHaveLength(0);
    } finally {
      h.watcher.dispose();
    }
  });

  it("reports that startup could not be verified without claiming the agent exited", async () => {
    const h = harness({
      terminal: "t9",
      status: "working",
      reply: "private-result",
      listed: true,
      answers: false,
      requireExpected: true,
    });
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await until(() => h.sent.length === 1, 4000);
    expect(h.sent[0].details).toMatchObject({ terminal: "t9", status: "failed", final: false });
    expect(h.sent[0].content).not.toContain("private-result");
    h.watcher.dispose();
  });

  it("delivers no stop while the user attends the helper and suppresses the Mark as done transition", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      busy: false,
      withUser: true,
      workingDocument: "/work/draft.md",
      reply: "user chat",
      listed: true,
      answers: true,
      ownedBy: "owner",
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await settle();
      expect(h.sent).toHaveLength(0);
      replica.withUser = false;
      await settle();
      expect(h.sent).toHaveLength(0);
      // Mark as done while the helper ended in error also has only the handoff notice.
      replica.withUser = true;
      replica.failed = true;
      replica.status = "error";
      await settle();
      replica.withUser = false;
      await settle();
      expect(h.sent).toHaveLength(0);
      // The same holds when the attended stop was a pending question.
      replica.withUser = true;
      replica.failed = false;
      replica.pendingQuestion = "Which file?";
      replica.status = "waiting";
      await settle();
      replica.withUser = false;
      await settle();
      expect(h.sent).toHaveLength(0);
      delete replica.pendingQuestion;
      replica.status = "working";
      replica.busy = true;
      await settle();
      replica.status = "done";
      replica.busy = false;
      answer(replica, "after handoff");
      await until(() => h.sent.length === 1);
      expect(h.sent[0].content).toContain("after handoff");
      expect(h.sent[0].content).toContain("Working document: /work/draft.md");
    } finally {
      h.watcher.dispose();
    }
  });

  it("keeps the attended working document and a suppressed baseline across an owner reload", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      busy: false,
      withUser: true,
      workingDocument: "/work/draft.md",
      reply: "user chat",
      listed: true,
      answers: true,
      ownedBy: "owner",
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await settle();
      expect(h.sent).toHaveLength(0);
      expect(
        h.entries.some(
          (entry) =>
            entry.customType === "herdr-helper-working-document" &&
            (entry.data as { path?: string }).path === "/work/draft.md",
        ),
      ).toBe(true);
      const branch = [
        {
          type: "message",
          id: "launch",
          message: {
            role: "toolResult",
            toolName: "replicate",
            isError: false,
            details: {
              terminal: "t9",
              name: "r",
              owner: "owner",
              since: 0,
              session: "replica-session",
            },
          },
        },
        ...h.entries.map((entry, index) => ({
          ...entry,
          id: `entry-${index}`,
          type: "custom",
        })),
      ];
      h.watcher.dispose();
      // Mark as done happens between observations, before the owner reloads.
      replica.withUser = false;
      const reloaded = harness(replica);
      try {
        reloaded.watcher.restore({
          cwd: "/repo",
          ui: { setStatus() {} },
          sessionManager: { getBranch: () => branch, getEntries: () => branch },
        } as never);
        await settle();
        expect(reloaded.sent).toHaveLength(0);
        // The next stop after the user's handoff is real owner work.
        replica.status = "working";
        replica.busy = true;
        await settle();
        replica.status = "done";
        replica.busy = false;
        answer(replica, "owner task finished");
        await until(() => reloaded.sent.length === 1);
        expect(reloaded.sent[0].content).toContain("owner task finished");
        expect(reloaded.sent[0].content).toContain("Working document: /work/draft.md");
      } finally {
        reloaded.watcher.dispose();
      }
    } finally {
      h.watcher.dispose();
    }
  });

  it("follows this session's open replicas again after a reload, without repeating a reported stop", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "done",
      reply: "reported",
      listed: true,
      answers: true,
      ownedBy: "owner",
    };
    const h = harness(replica);
    // Learn the signature of the state the original was already told about.
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    replica.status = "working";
    await settle();
    replica.status = "done";
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("reported");
    h.watcher.dispose();
    const reloaded = harness(replica);
    const reported = h.sent[0].details.signature;
    const result = (owner: string, terminal: string) => ({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "replicate",
        isError: false,
        details: { terminal, name: terminal, owner, since: 0 },
      },
    });
    const branch = [
      result("owner", "t9"),
      {
        type: "custom_message",
        customType: REPLICA_MESSAGE,
        details: { terminal: "t9", owner: "owner", signature: reported, final: false },
      },
      // A copy inherits its original's replicas; they are not its own.
      result("another-session", "t8"),
      result("owner", "t7"),
      { type: "custom", customType: REPLICA_CLOSED, data: { terminal: "t7", owner: "owner" } },
      result("owner", "t6"),
      {
        type: "custom_message",
        customType: REPLICA_MESSAGE,
        details: { terminal: "t6", owner: "owner", final: true },
      },
    ];
    const setStatus = vi.fn();
    const ctx = {
      cwd: "/repo",
      ui: { setStatus },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    };
    reloaded.watcher.restore(ctx as never);
    expect(reloaded.watcher.count).toBe(1);
    await settle();
    const oldCalls = h.calls.length;
    await settle();
    expect(h.calls).toHaveLength(oldCalls);
    expect(h.sent).toHaveLength(1);
    expect(reloaded.sent).toHaveLength(0);
    answer(replica, "new-after-reload");
    await until(() => reloaded.sent.length === 1);
    expect(reloaded.sent[0].content).toContain("new-after-reload");
    expect(h.sent).toHaveLength(1);
    // The restored owner can still write without a manual read of the helper.
    await expect(reloaded.service.send("herdr:t9", "continue")).resolves.toBeUndefined();
    expect(replica.ownedBy).toBe("owner");
    reloaded.watcher.dispose();
    expect(setStatus.mock.calls.some(([key]) => key === "herdr-replicas")).toBe(false);
  });

  it("suppresses a local reminder during active work and sends one reminder after it ends", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "herdr-reminder-"));
    const endpoint =
      process.platform === "win32"
        ? `\\\\.\\pipe\\herdr-reminder-${path.basename(dir)}`
        : path.join(dir, "core.sock");
    const server = createServer();
    const sockets: Socket[] = [];
    server.on("connection", (socket) => {
      // Disposal can close the subscriber before it consumes the snapshot.
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNRESET" && error.code !== "EPIPE") throw error;
      });
      sockets.push(socket);
      socket.once("data", () =>
        socket.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { seq: 1, terminals: [{ address: "t9", state: "live", status: { state: "working" } }] } })}\n`,
        ),
      );
    });
    server.listen(endpoint);
    await once(server, "listening");
    const replica: Fake = {
      terminal: "local/t9",
      status: "done",
      reply: "result",
      listed: true,
      answers: true,
      pending: [
        {
          kind: "shell",
          summary: "background job",
          state: "running",
          wakes: true,
          startedAt: Date.now(),
        },
      ],
    };
    const h = harness(replica, "owner", async () => 3000, 100, [replica], endpoint);
    try {
      h.watcher.follow({ terminal: replica.terminal, name: "r", restored: false }, "/repo");
      await until(() => h.sent.length === 1);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(h.sent).toHaveLength(1);
      replica.pending = [];
      await until(() => h.sent.length === 2);
      expect(h.sent.map((message) => message.details.reminded)).toEqual([false, true]);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(h.sent).toHaveLength(2);
    } finally {
      h.watcher.dispose();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("closes the old Core subscription and restores one follower on reload", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "herdr-reload-"));
    const endpoint =
      process.platform === "win32"
        ? `\\\\.\\pipe\\herdr-reload-${path.basename(dir)}`
        : path.join(dir, "core.sock");
    const server = createServer();
    const sockets: Socket[] = [];
    let subscriptions = 0;
    server.on("connection", (socket) => {
      // A follower can close before receiving the snapshot during reload.
      socket.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "ECONNRESET" && error.code !== "EPIPE") throw error;
      });
      socket.once("data", (bytes) => {
        const request = JSON.parse(bytes.toString()) as {
          id?: number;
          method?: string;
          params?: unknown;
        };
        if (request.method === "terminal.get") {
          socket.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { labels: {} } })}\n`,
          );
          return;
        }
        sockets.push(socket);
        expect(request).toMatchObject({ method: "events.subscribe", params: { terminal: "t9" } });
        socket.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { seq: 1, terminals: [{ address: "t9", state: "live", status: { state: "working" } }] } })}\n`,
        );
        subscriptions++;
      });
    });
    server.listen(endpoint);
    await once(server, "listening");
    const replica: Fake = {
      terminal: "local/t9",
      status: "working",
      reply: "before-reload",
      listed: true,
      answers: true,
      ownedBy: "owner",
    };
    const old = harness(replica, "owner", undefined, 300_000, [replica], endpoint);
    const reloaded = harness(replica, "owner", undefined, 300_000, [replica], endpoint);
    try {
      old.watcher.follow({ terminal: replica.terminal, name: "r", restored: false }, "/repo");
      await until(() => subscriptions === 1);
      replica.status = "done";
      sockets[0].write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: 2, terminal: "t9", type: "status", data: { status: { state: "done" } } } })}\n`,
      );
      await until(() => old.sent.length === 1 && subscriptions === 2);
      const closed = new Promise<void>((resolve) => sockets[1].once("close", resolve));
      old.watcher.dispose();
      await closed;
      const branch = [
        {
          type: "message",
          message: {
            role: "toolResult",
            toolName: "replicate",
            isError: false,
            details: { terminal: replica.terminal, name: "r", owner: "owner", since: 0 },
          },
        },
        {
          type: "custom_message",
          customType: REPLICA_MESSAGE,
          details: {
            terminal: replica.terminal,
            owner: "owner",
            signature: old.sent[0].details.signature,
            final: false,
          },
        },
      ];
      reloaded.watcher.restore({
        cwd: "/repo",
        ui: { setStatus() {} },
        sessionManager: { getBranch: () => branch, getEntries: () => branch },
      } as never);
      await until(() => subscriptions === 3);
      await settle();
      expect(reloaded.sent).toHaveLength(0);
      const oldCalls = old.calls.length;
      answer(replica, "after-reload");
      const reloadedClosed = new Promise<void>((resolve) => sockets[2].once("close", resolve));
      sockets[2].write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: 2, terminal: "t9", type: "status", data: { status: { state: "done" } } } })}\n`,
      );
      await until(() => reloaded.sent.length === 1);
      expect(reloaded.sent[0].content).toContain("after-reload");
      expect(old.sent).toHaveLength(1);
      expect(old.calls).toHaveLength(oldCalls);
      await reloadedClosed;
      reloaded.watcher.dispose();
    } finally {
      old.watcher.dispose();
      reloaded.watcher.dispose();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps both acknowledged stops across reload when a parallel launch delays a tool result", async () => {
    const reports: OwnershipReport[] = [];
    const replica: Fake = {
      terminal: "t9",
      session: "replica-session",
      status: "working",
      reply: "replica-result",
      listed: true,
      answers: true,
      async ownershipReport(report) {
        reports.push(report);
        return { state: "persisted" };
      },
    };
    const subagent: Fake = {
      terminal: "t8",
      session: "subagent-session",
      status: "working",
      reply: "subagent-result",
      listed: true,
      answers: true,
    };
    const h = harness(replica, "owner", undefined, 0, [replica, subagent]);
    const since = Date.now();
    const launch = (helper: Fake, toolName: "replicate" | "subagent") => ({
      type: "message",
      message: {
        role: "toolResult",
        toolName,
        isError: false,
        details: {
          terminal: helper.terminal,
          name: helper.terminal,
          owner: "owner",
          since,
          ...(toolName === "replicate" && { session: helper.session }),
        },
      },
    });
    const identity = (index: number) => ({
      ...h.entries[index],
      type: "custom",
      timestamp: new Date().toISOString(),
    });
    const receipt = ({ id, report, target, revision }: OwnershipReport) => ({
      type: "custom_message",
      customType: REPLICA_MESSAGE,
      details: {
        ...report.details,
        ownershipEventId: id,
        ownershipRecipientSession: "owner",
        ownershipEpoch: { target, revision },
      },
    });
    const stop = async (helper: Fake, count: number) => {
      answer(helper, helper.reply);
      helper.status = "done";
      await until(() => reports.length >= count);
    };
    const identify = () => h.entries.filter((entry) => entry.customType === HELPER_IDENTITY).length;
    try {
      h.watcher.follow(
        { terminal: replica.terminal, name: replica.terminal, since, restored: false },
        "/repo",
      );
      await until(() => identify() === 1);
      // Pi saves the replica's identity while the other tool is still running. The batch
      // then publishes both tool results, followed by the waking stop notices.
      const earlyIdentity = identity(0);
      h.watcher.follow(
        {
          terminal: subagent.terminal,
          name: subagent.terminal,
          kind: "subagent",
          since,
          restored: false,
        },
        "/repo",
      );
      await until(() => identify() === 2);
      await stop(replica, 1);
      await stop(subagent, 2);
      subagent.status = "working";
      await until(() => h.entries.some((entry) => entry.customType === "herdr-helper-active"));
      const activity = identity(2);
      await stop(subagent, 3);
      expect(reports.map(({ target }) => target.terminal)).toEqual(["t9", "t8", "t8"]);
      expect(reports.every(({ report }) => report.wake)).toBe(true);
      const branch = [
        earlyIdentity,
        launch(subagent, "subagent"),
        launch(replica, "replicate"),
        identity(1),
        receipt(reports[0]),
        receipt(reports[1]),
        activity,
        receipt(reports[2]),
      ].map((entry, index) => ({ ...entry, id: String(index) }));
      const acknowledged = reports.slice();
      h.watcher.restore({
        cwd: "/repo",
        ui: { setStatus() {} },
        sessionManager: { getBranch: () => branch, getEntries: () => branch },
      } as never);
      expect(h.watcher.count).toBe(2);
      await settle();
      expect(reports).toEqual(acknowledged);
      // They reply with the same text after reload, but these are two new stops.
      await stop(replica, 4);
      await stop(subagent, 5);
      await settle();
      expect(reports.slice(3).map(({ target, report }) => [target.terminal, report.wake])).toEqual([
        ["t9", true],
        ["t8", true],
      ]);
      expect(reports[3].report.content).toBe(reports[0].report.content);
      expect(reports[4].report.content).toBe(reports[2].report.content);
      expect(reports[3].report.details.signature).not.toBe(reports[0].report.details.signature);
      expect(reports[4].report.details.signature).not.toBe(reports[2].report.details.signature);
    } finally {
      h.watcher.dispose();
    }
  });

  it.each(["matching launch", "earlier launch", "different session", "other branch"])(
    "only applies an early identity to a matching launch: %s",
    (scenario) => {
      const terminal = "t9";
      const since = Date.now();
      const session = "replica-session";
      const h = harness({ terminal, listed: false, answers: false, reply: "", status: "done" });
      const identity = {
        id: "identity",
        type: "custom",
        customType: HELPER_IDENTITY,
        timestamp: new Date(since + (scenario === "earlier launch" ? -1 : 1)).toISOString(),
        data: { terminal, owner: "owner", pid: 7, session, revision: 1 },
      };
      const entries = [
        identity,
        {
          id: "launch",
          type: "message",
          message: {
            role: "toolResult",
            toolName: "replicate",
            isError: false,
            details: {
              terminal,
              name: terminal,
              owner: "owner",
              since,
              session: scenario === "different session" ? "new-session" : session,
            },
          },
        },
        {
          id: "close",
          type: "custom",
          customType: REPLICA_CLOSED,
          data: {
            terminal,
            owner: "owner",
            ownershipEpoch: { target: { root: terminal, terminal, session, pid: 7 }, revision: 1 },
          },
        },
      ];
      try {
        h.watcher.restore({
          cwd: "/repo",
          ui: { setStatus() {} },
          sessionManager: {
            getBranch: () => (scenario === "other branch" ? entries.slice(1) : entries),
            getEntries: () => entries,
          },
        } as never);
        // Only a matching identity authenticates the saved closure.
        expect(h.watcher.count).toBe(scenario === "matching launch" ? 0 : 1);
      } finally {
        h.watcher.dispose();
      }
    },
  );

  it("follows a persisted recovered helper once and remembers its closure across reloads", async () => {
    const h = harness({
      terminal: "t9",
      status: "done",
      reply: "fixture",
      listed: true,
      answers: true,
    });
    const branch: unknown[] = [
      {
        type: "custom_message",
        customType: "herdr-recovery",
        details: {
          helpers: [{ terminal: "t9", name: "fixture", owner: "owner", kind: "subagent" }],
        },
      },
    ];
    const ctx = {
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    };
    h.watcher.restore(ctx as never);
    expect(h.watcher.count).toBe(1);
    h.watcher.reconcile(ctx as never);
    await until(() => h.sent.length === 1);
    expect(h.sent[0].details).toMatchObject({ terminal: "t9", kind: "subagent", status: "idle" });
    expect(h.watcher.count).toBe(1);
    h.watcher.closed("t9");
    branch.push({
      type: "custom",
      customType: REPLICA_CLOSED,
      data: { terminal: "t9", owner: "owner" },
    });
    branch.push({
      type: "custom_message",
      customType: "herdr-recovery",
      details: { helpers: [{ terminal: "t9", name: "fixture", owner: "owner", kind: "subagent" }] },
    });
    h.watcher.reconcile(ctx as never);
    expect(h.watcher.count).toBe(0);
    h.watcher.restore(ctx as never);
    expect(h.watcher.count).toBe(0);
    h.watcher.stopAll();
  });

  it("does not resume a stale ownership revision after reload", async () => {
    const h = harness({
      terminal: "t9",
      status: "done",
      reply: "new-owner-result",
      listed: true,
      answers: true,
      revision: 2,
    });
    const branch = [
      {
        type: "custom",
        customType: "herdr-helper-tamed",
        data: { terminal: "t9", name: "r", owner: "owner" },
      },
      {
        type: "custom",
        customType: "herdr-helper-identity",
        data: { terminal: "t9", owner: "owner", pid: 7, session: "replica-session", revision: 0 },
      },
    ];
    h.watcher.restore({
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    } as never);
    await settle();
    expect(h.sent).toHaveLength(0);
    expect(h.watcher.count).toBe(0);
    h.watcher.stopAll();
  });

  it("delivers an intentional close once and does not restore its watch", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "fixture",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await until(() => h.entries.some((entry) => entry.customType === "herdr-helper-identity"));
    replica.status = "exited";
    replica.state = "finished";
    replica.retainedExit = true;
    replica.exit = { kind: "user", at: 1234 };
    await until(() => h.sent.length === 1 && h.watcher.count === 0);
    expect(h.sent[0].details).toMatchObject({ status: "exited", final: true, exit: replica.exit });
    const fresh = harness(replica);
    const branch = [
      {
        type: "custom",
        customType: HELPER_TAMED,
        data: { terminal: "t9", name: "r", owner: "owner" },
      },
      { type: "custom_message", customType: REPLICA_MESSAGE, details: h.sent[0].details },
    ];
    fresh.watcher.restore({
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    } as never);
    expect(fresh.watcher.count).toBe(0);
    expect(fresh.sent).toHaveLength(0);
  });

  it("reports an early exit after transient ownership read failures", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "exited",
      reply: "private-result",
      listed: true,
      answers: false,
      ownershipReadFailures: 2,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await until(() => h.sent.length === 1);
    expect(h.sent[0].details).toMatchObject({ terminal: "t9", status: "exited", final: false });
    expect(h.sent[0].content).not.toContain("private-result");
    replica.status = "done";
    replica.answers = true;
    replica.pid = 8;
    answer(replica, "after-early-exit");
    await until(() => h.sent.length === 2);
    expect(h.sent[1].content).toContain("after-early-exit");
    h.watcher.stopAll();
  });

  it("does not report an early exit if ownership changes while reads fail", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "exited",
      reply: "private-result",
      listed: true,
      answers: false,
      ownershipReadFailures: 100000,
    };
    const h = harness(replica);
    h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
    await until(() => h.commands.includes("agent.ownership"));
    replica.ownedBy = "other";
    replica.ownershipReadFailures = 0;
    await until(() => h.watcher.count === 0);
    expect(h.sent).toHaveLength(0);
  });

  it("uses the saved identity to check an exited helper after reload", async () => {
    const h = harness({
      terminal: "t9",
      status: "exited",
      reply: "x",
      listed: true,
      answers: false,
      requireExpected: true,
    });
    const branch = [
      {
        type: "custom",
        customType: "herdr-helper-tamed",
        data: { terminal: "t9", name: "r", owner: "owner" },
      },
      {
        type: "custom",
        customType: "herdr-helper-identity",
        data: { terminal: "t9", owner: "owner", pid: 7, session: "replica-session", revision: 0 },
      },
    ];
    h.watcher.restore({
      cwd: "/repo",
      ui: { setStatus() {} },
      sessionManager: { getBranch: () => branch, getEntries: () => branch },
    } as never);
    await until(() => h.sent.length === 1);
    expect(h.sent[0].details).toMatchObject({ status: "exited", final: false });
    h.watcher.stopAll();
  });

  it("reports a followed replica that exited while the original reloaded as exited, not as failed to start", async () => {
    const h = harness({
      terminal: "t9",
      status: "exited",
      reply: "x",
      listed: true,
      answers: false,
    });
    h.watcher.follow({ terminal: "t9", name: "r", since: 0, restored: true }, "/repo");
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("herdr:t9");
    expect(h.sent[0].details).toMatchObject({ status: "exited", final: false });
    h.watcher.stopAll();
  });

  it("delivers each stop once when a worktree move replaces the Pi socket", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    let move = true;
    const h = harness(replica, "owner", async () => {
      if (move) {
        move = false;
        replica.inspectFailures = 1;
      }
      return 3000;
    });
    try {
      h.watcher.follow({ terminal: "t9", name: "r", since: Date.now(), restored: false }, "/repo");
      await settle();
      replica.status = "done";
      answer(replica, "fixture at the worktree");
      await until(() => h.sent.length > 0);
      expect(h.sent[0].details).toMatchObject({ status: "idle", final: false });
      expect(h.sent[0].content).toContain("fixture at the worktree");
      await settle();
      expect(h.sent).toHaveLength(1);

      replica.status = "working";
      move = true;
      await settle();
      replica.status = "done";
      answer(replica, "fixture back at the original folder");
      await until(() => h.sent.length === 2);
      expect(h.sent[1].details).toMatchObject({ status: "idle", final: false });
      expect(h.sent[1].content).toContain("fixture back at the original folder");
      await settle();
      expect(h.sent).toHaveLength(2);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("follows a shared-App handoff and return and preserves its owner's authority", async () => {
    const replica: Fake = {
      terminal: "first/t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
      route: { root: "first/t9", moved: false },
    };
    const h = harness(replica);
    try {
      h.watcher.follow(
        { terminal: "first/t9", name: "r", since: Date.now(), restored: false },
        "/repo",
      );
      await until(() => h.entries.some((item) => item.customType === "herdr-helper-identity"));
      replica.terminal = "second/t9"; // Same bare ID, different core.
      replica.route = { root: "first/t9", moved: true };
      replica.pid = 48;
      await h.service.send("herdr:first/t9", "fixture write before the next report");
      expect(h.calls.find((item) => item.name === "agent.send")?.args).toMatchObject({
        terminal: "second/t9",
        pid: 48,
        session: "replica-session",
      });
      expect(await h.watcher.tame("herdr:second/t9", "status", "/repo")).toMatchObject({
        status: "mine",
      });

      replica.status = "done";
      answer(replica, "fixture away");
      await until(() => h.sent.length > 0);
      expect(h.sent[0].details.status).toBe("idle");
      expect(h.sent[0].content).toContain("fixture away");
      expect(h.sent[0].content).toContain("herdr:second/t9");
      await settle();
      expect(h.sent).toHaveLength(1);

      expect(await h.watcher.tame("herdr:first/t9", "claim", "/repo")).toMatchObject({
        terminal: "second/t9",
        action: "claim",
      });
      await settle();
      expect(h.sent).toHaveLength(1);
      expect(h.service.watchedTerminal("first/t9")).toBe("second/t9");

      replica.terminal = "first/t42";
      replica.pid = 91;
      replica.status = "working";
      await until(() => h.service.watchedTerminal("first/t9") === "first/t42");
      await settle();
      replica.status = "done";
      await settle();
      expect(h.sent).toHaveLength(1); // The transferred transcript alone is not a new stop.
      replica.status = "working";
      await settle();
      replica.status = "done";
      answer(replica, "fixture back");
      await until(() => h.sent.length === 2);
      expect(h.sent[1].details.status).toBe("idle");
      expect(h.sent[1].content).toContain("fixture back");
      expect(h.sent[1].content).toContain("herdr:first/t42");
      await settle();
      expect(h.sent).toHaveLength(2);

      await h.service.remove("herdr:first/t42");
      h.watcher.closed("first/t42");
      expect(h.calls.find((item) => item.name === "agent.remove")?.args).toMatchObject({
        terminal: "first/t42",
        pid: 91,
        session: "replica-session",
      });
      expect(h.watcher.count).toBe(0);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("restores a migrated watch and releases the current terminal through its original address", async () => {
    const replica: Fake = {
      terminal: "remote/t7",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
      route: { root: "local/t9", moved: true },
      revision: 3,
    };
    const h = harness(replica);
    try {
      h.watcher.follow(
        {
          terminal: "local/t9",
          name: "r",
          restored: true,
          identity: { pid: 97, session: "replica-session" },
          revision: 3,
        },
        "/repo",
      );
      await until(() => h.service.watchedTerminal("local/t9") === "remote/t7");
      expect(await h.watcher.tame("herdr:local/t9", "status", "/repo")).toMatchObject({
        terminal: "remote/t7",
        status: "mine",
      });
      await h.watcher.tame("herdr:local/t9", "release", "/repo");
      expect(h.watcher.count).toBe(0);
      expect(replica.ownedBy).toBeNull();
      await expect(h.service.send("herdr:remote/t7", "after release")).rejects.toMatchObject({
        code: "HERDR_READ_FIRST",
      });
    } finally {
      h.watcher.stopAll();
    }
  });

  it("does not grant authority over the replacement of a watched Pi", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: true }, "/repo");
      await until(() => h.entries.length > 0);
      replica.session = "replacement";
      replica.pid = 48;
      await expect(h.service.send("herdr:t9", "fixture refused")).rejects.toMatchObject({
        code: "HERDR_STALE_TARGET",
      });
      await expect(h.service.remove("herdr:t9")).rejects.toMatchObject({
        code: "HERDR_STALE_TARGET",
      });
      expect(h.commands).not.toContain("agent.send");
      expect(h.commands).not.toContain("agent.remove");
    } finally {
      h.watcher.stopAll();
    }
  });

  it("reports a genuine exit once even when the App omits the retained terminal from its list", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await until(() => h.entries.some((item) => item.customType === "herdr-helper-identity"));
      replica.status = "exited";
      replica.answers = false;
      replica.retainedExit = true;
      replica.listed = false;
      await until(() => h.sent.length > 0);
      expect(h.sent[0].details.status).toBe("exited");
      await settle();
      expect(h.sent).toHaveLength(1);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("reports the exit of a helper whose Pi left a live shell, whose ownership no longer reads by identity", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica);
    try {
      h.watcher.follow({ terminal: "t9", name: "r", restored: false }, "/repo");
      await until(() => h.entries.some((item) => item.customType === "herdr-helper-identity"));
      replica.status = "exited";
      replica.state = "live";
      replica.answers = false;
      replica.retainedExit = true;
      replica.piGone = true;
      await until(() => h.sent.length > 0);
      // No recorded exit: the Pi may be resumed in that shell, so the notice is not final.
      expect(h.sent[0].details).toMatchObject({ status: "exited", final: false });
      await settle();
      expect(h.sent).toHaveLength(1);
    } finally {
      h.watcher.stopAll();
    }
  });

  it("reports a watch that broke instead of going quiet", async () => {
    const replica: Fake = {
      terminal: "t9",
      status: "working",
      reply: "x",
      listed: true,
      answers: true,
    };
    const h = harness(replica, "owner", async () => {
      throw new Error("settings unavailable");
    });
    h.watcher.follow({ terminal: "t9", name: "r", since: Date.now(), restored: false }, "/repo");
    await settle();
    replica.status = "done";
    answer(replica, "result");
    await until(() => h.sent.length === 1);
    expect(h.sent[0].content).toContain("settings unavailable");
    expect(h.sent[0].details).toMatchObject({ status: "failed", final: true });
    await until(() => h.watcher.count === 0);
  });

  it("includes the replica name and assignment", () => {
    const text = replicaAssignment("check-auth", "Check auth.");
    expect(text).toContain("check-auth");
    expect(text).toContain("Check auth.");
  });
});
