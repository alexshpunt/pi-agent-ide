import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

export type Event =
  | { kind: "reply" | "reasoning"; at: string; text: string }
  | {
      kind: "call";
      at: string;
      tool: string;
      summary: string;
      state: "running" | "failed" | "done";
    };
export interface PendingItem {
  kind: string;
  summary: string;
  state: string;
  wakes: boolean | null;
  wakeOn?: string;
  startedAt: number;
  endedAt?: number;
}
export type AgentExit =
  | { kind: "user"; at: number }
  | { kind: "agent"; at: number; terminal: string; session: string }
  | { kind: "code"; code: number }
  | { kind: "signal"; signal: number };

export interface AgentLifecycle {
  exit?: AgentExit;
  state?: string;
  status?: string;
  exited?: boolean;
  slept_at?: number | null;
  wake_error?: string | null;
  wake_attempt_id?: string | null;
}
export interface Inspection extends AgentLifecycle {
  terminal: string;
  name?: string;
  state: string;
  pid: number;
  session: string;
  inspection: {
    busy: boolean;
    failed: boolean;
    aborted?: boolean;
    pending?: PendingItem[];
    pendingOmitted?: number;
    pendingQuestion?: string;
    lastError?: string;
    omitted: { calls: number; reasoning: number };
    events: Event[];
  };
}
type SleepStatus = "asleep" | "waking";
export type Status =
  | "working"
  | "waiting"
  | "idle"
  | "error"
  | "exited"
  | "stopped by user"
  | SleepStatus;

export function sleepState(value: AgentLifecycle): SleepStatus | undefined {
  return value.state === "asleep" || value.state === "waking" ? value.state : undefined;
}

function terminalStatus(value: AgentLifecycle): SleepStatus | "exited" | undefined {
  return (
    sleepState(value) ??
    (value.exited || value.status === "exited" || value.state !== "live" ? "exited" : undefined)
  );
}

export function agentStatusOf(value: AgentLifecycle): Status {
  const state = terminalStatus(value);
  if (state) return state;
  if (value.status === "blocked") return "waiting";
  if (value.status === "working" || value.status === "error") return value.status;
  return "idle";
}
export function statusOf(value: Inspection): Status {
  const state = terminalStatus(value);
  if (state) return state;
  if (value.inspection.pendingQuestion) return "waiting";
  if (value.inspection.busy) return "working";
  if (value.inspection.aborted) return "stopped by user";
  if (value.inspection.failed) return "error";
  return "idle";
}
export const clean = (text: string) =>
  stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000B-\u001F\u007F]/gu, "");
export const oneLine = (text: string) => clean(text).replace(/\s+/gu, " ").trim();

function isoTime(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15
    ? new Date(value).toISOString()
    : "unknown";
}

export function sleepDetails(value: AgentLifecycle): string | undefined {
  if (!sleepState(value)) return undefined;
  const last =
    value.status === "done" || value.status === "idle"
      ? "idle"
      : value.status === "blocked"
        ? "waiting"
        : value.status === "working" || value.status === "error"
          ? value.status
          : "unknown";
  return `last status: ${last} · slept at: ${isoTime(value.slept_at)}`;
}

export function intentionallyClosed(exit: AgentExit | undefined): boolean {
  return exit?.kind === "user" || exit?.kind === "agent";
}

export function exitReason(exit: AgentExit | undefined): string | undefined {
  switch (exit?.kind) {
    case "user": {
      return "closed by the user in the Herdr App";
    }
    case "agent": {
      return `closed by agent herdr:${oneLine(exit.terminal)}`;
    }
    case "code": {
      return `Pi exited with code ${exit.code}`;
    }
    case "signal": {
      return `crashed (signal ${exit.signal})`;
    }
    default: {
      return undefined;
    }
  }
}

export function appReason(value: unknown): string | undefined {
  return typeof value === "string" ? cut(oneLine(value), 300) || undefined : undefined;
}

/** Keep both ends and count removed UTF-16 characters, without splitting a surrogate. */
export function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let keep = Math.max(0, limit - 32);
  for (;;) {
    const head = text.slice(0, Math.ceil(keep / 2)).replace(/[\uD800-\uDBFF]$/u, "");
    const tail = keep < 2 ? "" : text.slice(-Math.floor(keep / 2)).replace(/^[\uDC00-\uDFFF]/u, "");
    const marker = `[… ${text.length - head.length - tail.length} characters cut …]`;
    const result = head + marker + tail;
    if (result.length <= limit || keep === 0) return result;
    keep -= result.length - limit;
  }
}
export function budgetValue(raw: unknown): number {
  if (typeof raw !== "string" || !/^\d+$/u.test(raw))
    throw new Error("Herdr read budget must be an integer from 500 to 20000");
  const value = Number(raw);
  if (value < 500 || value > 20000)
    throw new Error("Herdr read budget must be an integer from 500 to 20000");
  return value;
}

function pendingLine(item: PendingItem, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor(((item.endedAt ?? now) - item.startedAt) / 1000));
  const age = seconds >= 60 ? `${Math.floor(seconds / 60)}m` : `${seconds}s`;
  const started = isoTime(item.startedAt);
  return `${oneLine(item.kind)}: ${oneLine(item.summary)} · ${oneLine(item.state)} · started ${started} · ${age}${item.wakes === true ? ` · wakes on ${oneLine(item.wakeOn || "its event")}` : item.wakes === null ? " · wake unknown" : " · no wake registered"}`;
}

export function pendingVerdict(value: Inspection | undefined): string {
  const pending = value?.inspection.pending;
  if (!pending) return "pending work: unknown (snapshot unavailable)";
  if (value.inspection.pendingQuestion && !pending.some((item) => item.kind === "question"))
    return `waiting: question · ${cut(oneLine(value.inspection.pendingQuestion), 180)}`;
  const waking = pending.filter((item) => item.wakes);
  if (waking.length)
    return `waiting: ${waking.length} wake source${waking.length === 1 ? "" : "s"} · ${cut(pendingLine(waking[0]), 240)}`;
  if (value.inspection.pendingOmitted) return "pending work: wake sources may be omitted";
  if (pending.some((item) => item.wakes === null)) return "pending work: wake status unknown";
  return "nothing pending will wake it";
}

function pendingBlock(value: Inspection, budget: number): string | undefined {
  const pending = value.inspection.pending;
  if (!pending) return undefined;
  const lines: string[] = [];
  let omitted = value.inspection.pendingOmitted ?? 0;
  for (const item of pending) {
    const line = cut(pendingLine(item), Math.max(80, Math.min(300, budget - 60)));
    if (lines.join("\n").length + line.length + 40 > budget) {
      omitted++;
      continue;
    }
    lines.push(line);
  }
  if (omitted) lines.push(`… ${omitted} pending items omitted`);
  return lines.length ? lines.join("\n") : "none";
}

export function renderTimeline(value: Inspection, budget: number, unchanged = false): string {
  const snapshot = value.inspection;
  const status = statusOf(value);
  let header = `status: ${status} · ${oneLine(value.name || value.terminal)}`;
  const sticky: { prefix: string; text: string }[] = [];
  const retention = sleepDetails(value);
  if (retention) sticky.push({ prefix: "", text: retention });
  const wakeError = status === "asleep" ? appReason(value.wake_error) : undefined;
  if (wakeError) sticky.push({ prefix: "wake error: ", text: wakeError });
  const pending = pendingBlock(value, Math.floor(budget * 0.4));
  if (pending) sticky.push({ prefix: "pending: ", text: pending });
  if (status === "waiting" && snapshot.pendingQuestion)
    sticky.push({ prefix: "question: ", text: clean(snapshot.pendingQuestion) });
  const reason = status === "exited" ? exitReason(value.exit) : undefined;
  if (reason) sticky.push({ prefix: "reason: ", text: reason });
  else if (snapshot.lastError) sticky.push({ prefix: "error: ", text: clean(snapshot.lastError) });
  // Mandatory fields remain present even when a question alone exceeds the chosen budget.
  if (header.length > 160) header = cut(header, 160);
  const stickyBudget =
    budget - header.length - sticky.reduce((n, field) => n + field.prefix.length + 1, 0);
  if (sticky.reduce((n, field) => n + field.text.length, 0) > stickyBudget) {
    let remaining = stickyBudget;
    for (let i = 0; i < sticky.length; i++) {
      const field = sticky[i];
      field.text = cut(field.text, Math.floor(remaining / (sticky.length - i)));
      remaining -= field.text.length;
    }
  }
  const prelude = [header, ...sticky.map((field) => field.prefix + field.text)].join("\n");
  const events = snapshot.events.map((event) =>
    event.kind === "call"
      ? {
          kind: event.kind,
          text: `call: ${oneLine(event.tool)}${oneLine(event.summary) ? ` · ${oneLine(event.summary)}` : ""}${event.state === "done" ? "" : ` (${event.state})`}`,
        }
      : {
          kind: event.kind,
          text:
            event.kind === "reply"
              ? unchanged
                ? "unchanged since your last read"
                : clean(event.text)
              : cut(oneLine(event.text), 150),
        },
  );
  let omitted = snapshot.omitted.calls + snapshot.omitted.reasoning;
  const format = () => {
    const lines = [prelude];
    let marked = false;
    for (const event of events) {
      if (!marked && event.kind !== "reply") {
        if (omitted) lines.push(`… ${omitted} earlier steps`);
        marked = true;
      }
      lines.push(
        event.kind === "call"
          ? event.text
          : `${event.kind === "reply" ? "reply" : "thinking"}: ${event.text}`,
      );
    }
    if (!marked && omitted) lines.push(`… ${omitted} earlier steps`);
    return lines.join("\n");
  };
  const drop = (kind: "call" | "reasoning") => {
    const index = events.findIndex((event) => event.kind === kind);
    if (index < 0) return false;
    events.splice(index, 1);
    omitted++;
    return true;
  };
  let reply = events.find((event) => event.kind === "reply");
  if (format().length > budget && status === "working" && reply && !unchanged) {
    const available = budget - (format().length - reply.text.length);
    if (available >= 40) reply.text = cut(reply.text, Math.min(600, available));
    else {
      events.splice(events.indexOf(reply), 1);
      reply = undefined;
    }
  }
  for (const kind of status === "working"
    ? (["reasoning", "call"] as const)
    : (["call", "reasoning"] as const)) {
    while (format().length > budget && drop(kind)) {
      /* preserve the newest steps */
    }
  }
  if (format().length > budget && reply) {
    const available = budget - (format().length - reply.text.length);
    if (available >= 40) reply.text = cut(reply.text, available);
    else events.splice(events.indexOf(reply), 1);
  }
  // A very long mandatory question may leave no space for a steps marker.
  if (format().length > budget) omitted = 0;
  return format();
}

type Cursor = { pid: number; session: string; replyAt?: string; replyHash?: string };
/** Identify the latest reply, so a changed reply is detected without trusting the target's clock. */
export function replyHashOf(value: Inspection): string | undefined {
  const reply = value.inspection.events.find((event) => event.kind === "reply");
  return reply && reply.kind !== "call"
    ? createHash("sha256").update(`${reply.at}\0${reply.text}`).digest("hex")
    : undefined;
}
function cursorOf(value: Inspection): Cursor {
  const reply = value.inspection.events.find((event) => event.kind === "reply");
  return {
    pid: value.pid,
    session: value.session,
    ...(reply && reply.kind !== "call"
      ? {
          replyAt: reply.at,
          replyHash: replyHashOf(value),
        }
      : {}),
  };
}
export class ReadCursor {
  private owners = new Map<string, Map<string, Cursor>>();
  unchanged(owner: string, value: Inspection): boolean {
    const previous = this.owners.get(owner)?.get(value.terminal),
      next = cursorOf(value);
    return (
      !!previous &&
      !!next.replyHash &&
      previous.pid === next.pid &&
      previous.session === next.session &&
      previous.replyAt === next.replyAt &&
      previous.replyHash === next.replyHash
    );
  }
  record(owner: string, value: Inspection): void {
    let terminals = this.owners.get(owner);
    if (!terminals) this.owners.set(owner, (terminals = new Map<string, Cursor>()));
    terminals.set(value.terminal, cursorOf(value));
  }
  /** Record only the agent's identity, keeping its reply unread, unless a read already recorded it. */
  pin(owner: string, value: Inspection): void {
    let terminals = this.owners.get(owner);
    if (!terminals) this.owners.set(owner, (terminals = new Map<string, Cursor>()));
    if (!terminals.has(value.terminal))
      terminals.set(value.terminal, { pid: value.pid, session: value.session });
  }
  replyHash(owner: string, terminal: string): string | undefined {
    return this.owners.get(owner)?.get(terminal)?.replyHash;
  }
  forget(owner: string, terminal: string): void {
    this.owners.get(owner)?.delete(terminal);
  }
  identity(owner: string, terminal: string): { pid: number; session: string } | undefined {
    const value = this.owners.get(owner)?.get(terminal);
    return value ? { pid: value.pid, session: value.session } : undefined;
  }
}
