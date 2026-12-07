import { ASSIGNMENT_MARKER } from "./helper-guidance.ts";
import { cut, oneLine } from "./timeline.ts";

/**
 * Parked bookmarks, as Herdr's `agent.parked` command lists them. A bookmark is what the App keeps of
 * an idle helper that its owner closed: enough to start the same Pi session again.
 */
export const PARKED_STATES = ["parked", "closing", "restoring", "restored-by-user"] as const;
export type ParkedState = (typeof PARKED_STATES)[number];
export type ParkedRelation = "subagent" | "replica";

export interface ParkedItem {
  id: string;
  name: string;
  state: ParkedState;
  relation: ParkedRelation;
  /** Epoch milliseconds. */
  parkedAt: number;
  /** The first 1024 characters of the launch assignment. */
  task: string;
  child: {
    session: string;
    sessionFile?: string;
    folder: string;
    machine?: string;
    model?: string;
    thinking?: string;
    depth?: number;
    profile?: string;
  };
  /** Set while restoring, and once the user restored it. */
  terminal?: string;
  restoredAt?: number;
}

const FIRST_WORDS = 80;
const DAY_MS = 86_400_000;

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function item(value: unknown): ParkedItem | undefined {
  const raw = object(value);
  const child = object(raw?.child);
  const id = text(raw?.id);
  const name = text(raw?.name);
  const session = text(child?.session);
  const folder = text(child?.folder);
  const parkedAt = count(raw?.parkedAt);
  if (!raw || !child || !id || !name || !session || !folder || parkedAt === undefined)
    return undefined;
  if (!PARKED_STATES.includes(raw.state as ParkedState)) return undefined;
  if (raw.relation !== "subagent" && raw.relation !== "replica") return undefined;
  return {
    id,
    name,
    state: raw.state as ParkedState,
    relation: raw.relation,
    parkedAt,
    task: typeof raw.task === "string" ? raw.task : "",
    child: {
      session,
      folder,
      ...(text(child.sessionFile) && { sessionFile: text(child.sessionFile) }),
      ...(text(child.machine) && { machine: text(child.machine) }),
      ...(text(child.model) && { model: text(child.model) }),
      ...(text(child.thinking) && { thinking: text(child.thinking) }),
      ...(count(child.depth) !== undefined && { depth: count(child.depth) }),
      ...(text(child.profile) && { profile: text(child.profile) }),
    },
    ...(text(raw.terminal) && { terminal: text(raw.terminal) }),
    ...(count(raw.restoredAt) !== undefined && { restoredAt: count(raw.restoredAt) }),
  };
}

/** The bookmarks of an `agent.parked` reply, or undefined when it is not the documented shape. */
export function parkedReply(value: unknown): ParkedItem[] | undefined {
  const items = object(value)?.items;
  if (!Array.isArray(items)) return undefined;
  const parsed = items.map(item);
  return parsed.every((entry) => entry !== undefined) ? parsed : undefined;
}

/** Address of one bookmark: `herdr:parked/<id or name>`. */
export function parkedAddress(source: string): string | undefined {
  return /^herdr:parked\/([^\s/:#]+)$/u.exec(source)?.[1];
}

const BOOKMARK_ID = /^pk-[0-9a-f]+$/u;
export const isBookmarkId = (value: string) => BOOKMARK_ID.test(value);

/** The bookmark an id or a name selects; an id wins over a name. */
export function selectParked(items: ParkedItem[], selector: string): ParkedItem[] {
  const byId = items.filter((entry) => entry.id === selector);
  return byId.length ? byId : items.filter((entry) => entry.name === selector);
}

/** How long ago, in the largest whole unit. */
export function parkedAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (ms < DAY_MS) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(ms / DAY_MS)}d`;
}

/**
 * The task without the role preamble that `replicate` and `subagent` put before it, and without the
 * sender tag the launch carries.
 */
export function taskSummary(task: string, limit = FIRST_WORDS): string {
  const marker = task.indexOf(ASSIGNMENT_MARKER);
  const body = marker >= 0 ? task.slice(marker + ASSIGNMENT_MARKER.length) : task;
  const plain = oneLine(body.replace(/^\s*<hc from="[^"]*">/u, "").replace(/<\/hc>\s*$/u, ""));
  return plain.length > limit ? `${plain.slice(0, limit - 1).trimEnd()}…` : plain;
}

function stateNote(entry: ParkedItem): string {
  switch (entry.state) {
    case "restored-by-user": {
      return entry.terminal
        ? `restored by the user as herdr:${entry.terminal}; tame can claim it`
        : "restored by the user; tame can claim it";
    }
    case "restoring": {
      return entry.terminal ? `restoring as herdr:${entry.terminal}` : "restoring";
    }
    case "closing": {
      return "closing";
    }
    default: {
      return "";
    }
  }
}

/** One line of the `herdr:` listing. */
export function parkedLine(entry: ParkedItem, now = Date.now()): string {
  const where = `${entry.child.machine ? `${entry.child.machine}:` : ""}${entry.child.folder}`;
  const parts = [
    entry.id,
    oneLine(entry.name),
    entry.relation,
    `parked ${parkedAge(now - entry.parkedAt)} ago`,
    ...(entry.child.model ? [oneLine(entry.child.model)] : []),
    oneLine(where),
    ...(stateNote(entry) ? [stateNote(entry)] : []),
    ...(entry.task ? [taskSummary(entry.task)] : []),
  ];
  return parts.join(" · ");
}

/** One line of the `herdr:` listing; only an entry (an agent or a bookmark) is a search target. */
export interface ListingLine {
  line: string;
  entry: boolean;
}

/** The whole listing of `herdr:`: agent lines, then the parked bookmarks when there are any. */
export function listingLines(
  agentLines: string[],
  parked: ParkedItem[],
  now = Date.now(),
): ListingLine[] {
  const entry = (line: string) => ({ line, entry: true });
  const filler = (line: string) => ({ line, entry: false });
  const agents = agentLines.length ? agentLines.map(entry) : [filler("No Pi agents in Herdr.")];
  return parked.length
    ? [
        ...agents,
        filler(""),
        filler("Parked:"),
        ...parked.map((item) => entry(parkedLine(item, now))),
      ]
    : agents;
}

/** One bookmark as `herdr:parked/<id>` reads it. */
export function parkedText(entry: ParkedItem, now = Date.now()): string {
  const fields: [string, string | undefined][] = [
    ["id", entry.id],
    ["name", oneLine(entry.name)],
    ["state", entry.state],
    ["relation", entry.relation],
    [
      "parked",
      `${new Date(entry.parkedAt).toISOString()} (${parkedAge(now - entry.parkedAt)} ago)`,
    ],
    ["model", entry.child.model && oneLine(entry.child.model)],
    ["thinking", entry.child.thinking && oneLine(entry.child.thinking)],
    ["profile", entry.child.profile && oneLine(entry.child.profile)],
    ["depth", entry.child.depth?.toString()],
    ["machine", entry.child.machine && oneLine(entry.child.machine)],
    ["folder", oneLine(entry.child.folder)],
    ["session", entry.child.session],
    ["session file", entry.child.sessionFile],
    ["terminal", entry.terminal && `herdr:${entry.terminal}`],
    [
      "restored",
      entry.restoredAt === undefined ? undefined : new Date(entry.restoredAt).toISOString(),
    ],
  ];
  const head = fields
    .filter((field): field is [string, string] => field[1] !== undefined)
    .map(([key, value]) => `${key}: ${value}`);
  const next =
    entry.state === "parked"
      ? `Restore it with restore({bookmark: "${entry.id}"}); delete herdr:parked/${entry.id} forgets it.`
      : stateNote(entry)
        ? `${stateNote(entry)[0].toUpperCase()}${stateNote(entry).slice(1)}.`
        : "";
  const task = entry.task ? [`task: ${cut(entry.task, 1024)}`] : [];
  return [...head, ...task, ...(next ? ["", next] : [])].join("\n");
}

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        const found = object(entry);
        return found ? [found] : [];
      })
    : [];
const show = (value: unknown) => (typeof value === "string" ? oneLine(value) : "unknown");

/** One blocking descendant of a park: its terminal, name, status, depth and how it is owned. */
function nodeText(node: Record<string, unknown>): string {
  const depth = typeof node.depth === "number" ? ` · depth ${node.depth}` : "";
  return `${show(node.terminal)} · ${show(node.name ?? node.terminal)} · ${show(node.status ?? node.state)}${depth} · ${show(node.relation)}`;
}

/** One pending item that keeps a helper from being idle: its kind, summary and age. */
function workText(item: Record<string, unknown>): string {
  const age = typeof item.ageMs === "number" ? ` · ${parkedAge(item.ageMs)}` : "";
  return `${show(item.kind)}: ${show(item.summary)}${age}`;
}

const list = (lines: string[]) => (lines.length ? `\n${lines.join("\n")}` : "");

const WORKING_ADVICE: Record<string, string> = {
  turn: "It is working on a turn. Wait for it to stop, then park it.",
  hold: "Herdr holds it awake for unfinished work. Wait for that work to end, then park it.",
  busy: "It is busy. Wait for it to stop, then park it.",
  question: "It waits for an answer. Answer it, wait for it to stop, then park it.",
  pending: "It has pending work. Wait for that work to end, then park it.",
  unreadable: "Herdr cannot read its state, so it cannot be shown to be idle. Use delete instead.",
};

/**
 * What the agent reads for a parking refusal: the cause, the blocking items and what to do. Tests assert
 * the code and the data, never this text.
 */
export function refusalText(code: string, data: Record<string, unknown>): string {
  switch (code) {
    case "HERDR_PARK_NOT_OWNER": {
      const owner = object(data.owner);
      return owner
        ? `Only the recorded owner can park this agent; it belongs to ${show(owner.terminal)}. Nothing was closed.`
        : "Only the recorded owner can park this agent, and you are not it (or your read of its owner is stale). Nothing was closed.";
    }
    case "HERDR_PARK_NOT_HELPER": {
      return data.relation === "tamed"
        ? "This agent is tamed: park closes only your own replicas and sub-agents. Release it with tame or close it with delete. Nothing was closed."
        : "The user started this agent, so it is not your helper to park. Nothing was closed.";
    }
    case "HERDR_PARK_STALE": {
      return "The agent's Pi or session changed since your last read. Read it again, then park it. Nothing was closed.";
    }
    case "HERDR_PARK_SPLIT_TAB": {
      return "The agent's tab holds other panes, so closing it would close them too. Nothing was closed.";
    }
    case "HERDR_PARK_DESCENDANTS": {
      const nodes = records(data.nodes);
      return `The agent still owns ${nodes.length} unfinished ${nodes.length === 1 ? "agent" : "agents"}, so nothing was closed:${list(nodes.map(nodeText))}\nPark or close them first, deepest first, or close the whole subtree with delete on its /subtree address.`;
    }
    case "HERDR_PARK_WORKING": {
      const items = records(data.items);
      const advice = WORKING_ADVICE[String(data.reason)] ?? "It is not idle.";
      return `The agent is not idle, so nothing was closed. ${advice}${list(items.map(workText))}`;
    }
    case "HERDR_PARK_NOT_REOPENABLE": {
      return `Herdr cannot reopen this agent on its own session${typeof data.reason === "string" ? ` (${oneLine(data.reason)})` : ""}, so it was not closed. Close it with delete if you are done with it.`;
    }
    case "HERDR_PARK_FULL": {
      const items = records(data.items);
      return `You already hold ${typeof data.limit === "number" ? data.limit : "the most"} parked agents, so nothing was closed. Forget one with delete on herdr:parked/<id>:${list(items.map((entry) => `${show(entry.id)} · ${show(entry.name)}`))}`;
    }
    case "HERDR_PARK_CONFLICT": {
      return "Herdr's bookmark list kept changing, so nothing happened. Try again.";
    }
    case "HERDR_PARK_UNKNOWN": {
      return `You have no parked agent ${show(data.id)}. Read herdr: for your bookmarks.`;
    }
    case "HERDR_PARK_BUSY": {
      return "Another restore of this bookmark is in flight. Wait for it, then read herdr: to find the restored agent.";
    }
    case "HERDR_PARK_SESSION_OPEN": {
      return `A running agent already holds this session: herdr:${show(data.terminal)}. Nothing was started; use that agent.`;
    }
    case "HERDR_PARK_UNAVAILABLE": {
      return `The bookmark cannot be restored now (${show(data.reason)}): ${show(data.detail)}. It is kept; fix that and try again, or forget it.`;
    }
    case "HERDR_PARK_RESTORED_BY_USER": {
      return `The user already restored this agent as herdr:${show(data.terminal)}. Claim it with tame if you want it as your helper.`;
    }
    case "HERDR_PARK_LAUNCH_FAILED": {
      return "Herdr could not start the restored agent. The bookmark is kept; try again.";
    }
    case "HERDR_PARK_INVALID": {
      return `Herdr rejected the arguments${typeof data.detail === "string" ? ` (${oneLine(data.detail)})` : ""}. Nothing changed.`;
    }
    case "HERDR_PARK_FAILED": {
      return `Herdr could not complete the request${typeof data.detail === "string" ? ` (${oneLine(data.detail)})` : ""}. Nothing changed; try again.`;
    }
    case "HERDR_PARKED": {
      return `herdr:${show(data.terminal)} was parked as ${show(data.bookmark)} (${show(data.name)}) and no longer runs. Restore it with restore({bookmark: "${show(data.bookmark)}"}).`;
    }
    default: {
      return `Herdr refused the request (${code}). Nothing changed.`;
    }
  }
}
