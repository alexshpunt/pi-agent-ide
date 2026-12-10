import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { clean, oneLine } from "./timeline.ts";
import { secondaryState, stringArray } from "./checkpoint-secondary.ts";

export const TRANSFER_MESSAGE = "herdr-ownership";
export const STOP_MESSAGE = "herdr-replica";
export const TRANSFER_ENTRY = "herdr-ownership-transfer";
const id = Type.String({ minLength: 1 });
const revision = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const pid = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const recipient = Type.Object({ terminal: id, session: id });
const target = Type.Object({
  terminal: id,
  session: id,
  root: id,
  pid: Type.Optional(Type.Union([pid, Type.Null()])),
});
const header = { version: Type.Literal(1), id, recipient, revision };
const transfer = {
  ...header,
  requestId: id,
  target: Type.Object({
    ...target.properties,
    name: id,
    status: id,
    task: Type.Optional(Type.String()),
    baseline: Type.Optional(Type.String()),
  }),
  oldOwner: Type.Union([recipient, Type.Null()]),
  newOwner: Type.Union([recipient, Type.Null()]),
  superseded: Type.Optional(Type.Boolean()),
};
const gain = Type.Object({ kind: Type.Literal("gain"), ...transfer, newOwner: recipient });
const loss = Type.Object({ kind: Type.Literal("loss"), ...transfer });
const moved = Type.Object({ kind: Type.Literal("moved"), ...transfer });
const baseline = Type.Object({ kind: Type.Literal("baseline"), ...header, target });
const report = Type.Object({
  kind: Type.Literal("report"),
  ...header,
  target: Type.Object({ ...target.properties, session: Type.Union([id, Type.Null()]) }),
  report: Type.Object({
    customType: Type.Literal(STOP_MESSAGE),
    content: Type.String(),
    details: Type.Record(Type.String(), Type.Unknown()),
    wake: Type.Boolean(),
  }),
});
const eventSchema = Type.Union([gain, loss, moved, baseline, report]);
const watchChange = Type.Union([gain, loss]);

export type WatchChange = Static<typeof watchChange>;
export type TransferEvent = WatchChange | Static<typeof moved>;
export type OwnershipReport = Pick<Static<typeof report>, "id" | "target" | "revision" | "report">;
export type OwnershipEpoch = { target: Static<typeof target>; revision: number };
export type Receipt = { state: "persisted" | "queued" | "deferred" | "refused" };
export type OwnershipReply = Receipt | { state: "observed"; signature?: string };
export type OwnershipReceiver = { version: 1; root: 1; receive(event: unknown): OwnershipReply };

export function watchChangeOf(value: unknown): WatchChange | undefined {
  return Value.Check(watchChange, value) ? value : undefined;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function sameRecipient(a: Static<typeof recipient> | null, b: Static<typeof recipient>): boolean {
  return a?.terminal === b.terminal && a.session === b.session;
}

function transferText(event: TransferEvent): string {
  const { target, newOwner } = event;
  const helper = `${oneLine(target.name)} (herdr:${target.terminal})`;
  if (event.kind === "gain")
    return [
      `You are now responsible for ${helper}.`,
      `Status at transfer: ${oneLine(target.status)}.`,
      target.task ? `Task: ${clean(target.task)}` : "Task not recorded.",
    ].join("\n");
  if (!newOwner) {
    if (event.superseded)
      return `${helper} became independent in an earlier transfer. Ownership has since changed.`;
    return event.kind === "loss"
      ? `You no longer follow ${helper}. It is now independent.`
      : "You are now independent.";
  }
  const owner = `herdr:${newOwner.terminal}`;
  if (event.superseded)
    return `An earlier transfer assigned ${helper} to ${owner}. Ownership has since changed.`;
  return event.kind === "loss"
    ? `You no longer follow ${helper}. Its new owner is ${owner}.`
    : `Your new owner is ${owner}.`;
}

export function snapshotOwnership(ctx: ExtensionContext): { receipts: string[] } {
  const receipts = new Set<string>();
  for (const entry of ctx.sessionManager.getEntries()) {
    const saved = record(secondaryState(entry, "ownership"));
    for (const receipt of stringArray(saved?.receipts)) receipts.add(receipt);
    if (
      entry.type !== "custom_message" ||
      (entry.customType !== TRANSFER_MESSAGE && entry.customType !== STOP_MESSAGE)
    )
      continue;
    const details = record(entry.details);
    if (
      typeof details?.ownershipEventId === "string" &&
      typeof details.ownershipRecipientSession === "string"
    )
      receipts.add(JSON.stringify([details.ownershipEventId, details.ownershipRecipientSession]));
  }
  return { receipts: [...receipts] };
}
function knownMessage(context: ExtensionContext, id: string, session: string): Receipt | undefined {
  const manager = context.sessionManager;
  const entry = manager.getEntries().findLast((entry) => {
    if (entry.type !== "custom_message") return false;
    if (entry.customType !== TRANSFER_MESSAGE && entry.customType !== STOP_MESSAGE) return false;
    const details = record(entry.details);
    return details?.ownershipEventId === id && details.ownershipRecipientSession === session;
  });
  if (!entry && !snapshotOwnership(context).receipts.includes(JSON.stringify([id, session])))
    return undefined;
  const file = manager.getSessionFile();
  // Pi keeps custom entries in memory until a fresh session starts a conversation.
  return { state: file && existsSync(file) ? "persisted" : "queued" };
}

/** Receive only envelopes the managed extension authenticated and admitted under the App fence. */
export function registerOwnershipEvents(
  pi: ExtensionAPI,
  watch: {
    change(event: WatchChange): boolean;
    baseline(epoch: OwnershipEpoch): string | undefined;
    observed(epoch: Pick<OwnershipReport, "target" | "revision">, signature: string): void;
  },
): void {
  let context: ExtensionContext | undefined;
  let blocked = false;
  const queued = new Map<string, "quiet" | "steer" | "start" | "deferred-start">();
  let stopWatchingSteers: (() => void) | undefined;

  function watchSteers(): void {
    // Pi builds a session projection for this hook, so subscribe only while tracking steers.
    stopWatchingSteers ??= pi.on("agent_before_settle", ({ context }) => {
      const remaining = new Set(
        context.pendingMessages.flatMap((message) => {
          if (message.role !== "custom") return [];
          if (message.customType !== TRANSFER_MESSAGE && message.customType !== STOP_MESSAGE)
            return [];
          const id = record(message.details)?.ownershipEventId;
          return typeof id === "string" ? [id] : [];
        }),
      );
      // TUI dequeue can silently clear custom steers without aborting the run.
      // Let the App retry after checking the ownership epoch again.
      for (const [id, pending] of queued) {
        if (pending === "steer" && !remaining.has(id)) queued.delete(id);
      }
    });
  }

  function unwatchSteers(): void {
    stopWatchingSteers?.();
    stopWatchingSteers = undefined;
  }
  const receiver: OwnershipReceiver = {
    version: 1,
    root: 1,
    receive(value) {
      const ctx = context;
      if (!ctx || !Value.Check(eventSchema, value)) return { state: "refused" };
      const { id, recipient, target, kind } = value;
      if (ctx.sessionManager.getSessionId() !== recipient.session) return { state: "refused" };
      if (kind === "baseline") {
        const signature = watch.baseline(value);
        return { state: "observed", ...(signature !== undefined && { signature }) };
      }
      if (
        (kind === "gain" && (!sameRecipient(value.newOwner, recipient) || value.superseded)) ||
        (kind === "loss" && !sameRecipient(value.oldOwner, recipient)) ||
        (kind === "moved" && !sameRecipient(target, recipient))
      )
        return { state: "refused" };
      const known = knownMessage(ctx, id, recipient.session);
      if (known) {
        if (known.state === "persisted") queued.delete(id);
        return known;
      }
      const pending = queued.get(id);
      const idle = ctx.isIdle();
      // A dispatch that started synchronously cannot still be queued after it
      // returns to idle. The void sendMessage API may have swallowed a start error.
      if (pending && !(pending === "start" && idle)) return { state: "queued" };

      const wake = kind === "report" ? value.report.wake : kind === "gain";
      // During startup, cancellation or post-run hooks we wait for a new App admission.
      if (wake && (blocked || (!idle && (!ctx.signal || ctx.signal.aborted))))
        return { state: "deferred" };
      const notice =
        value.kind === "loss" || value.kind === "moved"
          ? { ...value, target: { ...value.target, task: undefined } }
          : value;
      if ((notice.kind === "gain" || notice.kind === "loss") && !watch.change(notice))
        return { state: "refused" };

      const customType = kind === "report" ? value.report.customType : TRANSFER_MESSAGE;
      const content = kind === "report" ? value.report.content : transferText(value);
      const details = {
        ...(notice.kind === "report" ? notice.report.details : notice),
        ownershipEventId: id,
        ownershipRecipientSession: recipient.session,
        ...(kind === "report" && { ownershipEpoch: { target, revision: value.revision } }),
      };
      queued.set(id, wake ? (idle ? "deferred-start" : "steer") : "quiet");
      try {
        if (wake && !idle && ctx.mode === "tui") watchSteers();
        pi.sendMessage(
          { customType, content, details, display: false },
          wake ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: false },
        );
        // A send from an agent_settled hook can still be deferred by Pi.
        if (wake && idle && !ctx.isIdle()) queued.set(id, "start");
      } catch (error) {
        queued.delete(id);
        throw error;
      }
      if (kind === "report" && typeof value.report.details.signature === "string")
        watch.observed(value, value.report.details.signature);
      const state = knownMessage(ctx, id, recipient.session);
      if (state?.state === "persisted") queued.delete(id);
      return state ?? { state: "queued" };
    },
  };
  pi.events.on("herdr:ownership-event", (event: unknown) => {
    const provide = record(event)?.provide;
    if (context && typeof provide === "function")
      (provide as (api: OwnershipReceiver) => void)(receiver);
  });
  pi.events.on("herdr:blocked", (event: unknown) => {
    const active = record(event)?.active;
    if (typeof active === "boolean") blocked = active;
  });
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "custom") return;
    const id = record(event.message.details)?.ownershipEventId;
    if (typeof id === "string" && queued.get(id) === "deferred-start") queued.set(id, "start");
  });
  pi.on("agent_settled", (event, ctx) => {
    const session = ctx.sessionManager.getSessionId();
    for (const [id, pending] of queued) {
      // TUI clears steers on abort, but RPC can retain them.
      // Recovery never sends here: the next App retry must recheck the epoch.
      if (
        knownMessage(ctx, id, session)?.state === "persisted" ||
        (event.aborted && ctx.mode === "tui" && pending === "steer")
      )
        queued.delete(id);
    }
    if (![...queued.values()].includes("steer")) unwatchSteers();
  });
  pi.on("session_start", (_event, ctx) => {
    context = ctx;
    pi.events.emit("herdr:ownership-event-ready", { version: 1 });
  });
  pi.on("session_shutdown", () => {
    context = undefined;
    blocked = false;
    queued.clear();
    unwatchSteers();
  });
}
