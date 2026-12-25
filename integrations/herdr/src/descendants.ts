import { oneLine } from "./timeline.ts";

/**
 * Herdr's `agent.descendants` command: the owner tree below an agent.
 *
 * With `terminal` it returns that agent as `target` and every agent below it by owner edges, any depth,
 * `depth` counting from 1 for its direct children. Without `terminal` it returns every agent that has
 * a recorded owner, flat, and `depth` is null. An agent the user started with `agent` has no owner, so
 * it is never a descendant.
 */
export type Relation = "subagent" | "replica" | "tamed" | "unclassified";
export type TerminalState = "live" | "asleep" | "waking" | "finished";
export interface OwnerRef {
  terminal: string;
  session: string;
}
export interface DescendantTarget {
  terminal: string;
  name: string | null;
  state: TerminalState;
  status: string | null;
  /** Its Pi is gone, whatever the terminal still runs. */
  exited: boolean;
  pid: number | null;
  session: string | null;
  owner: OwnerRef | null;
  /** The recorded owner is gone: its terminal finished or vanished, or its Pi exited. */
  orphan: boolean;
}
export interface DescendantNode {
  terminal: string;
  name: string | null;
  /** The recorded owner's terminal. */
  parent: string | null;
  depth: number | null;
  relation: Relation;
  state: TerminalState;
  status: string | null;
  exited: boolean;
  orphan: boolean;
  pid: number | null;
  session: string | null;
}
export interface DescendantsReply {
  target?: DescendantTarget;
  descendants: DescendantNode[];
}

const states = new Set(["live", "asleep", "waking", "finished"]);
const relations = new Set(["subagent", "replica", "tamed"]);
const text = (value: unknown) => (typeof value === "string" && value ? value : null);
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function node(value: unknown): DescendantNode | undefined {
  const item = object(value);
  const terminal = text(item?.terminal);
  if (!item || !terminal || typeof item.state !== "string" || !states.has(item.state))
    return undefined;
  return {
    terminal,
    name: text(item.name),
    parent: text(item.parent),
    depth: count(item.depth),
    relation: relations.has(item.relation as string) ? (item.relation as Relation) : "unclassified",
    state: item.state as TerminalState,
    status: text(item.status),
    exited: item.exited === true,
    orphan: item.orphan === true,
    pid: count(item.pid),
    session: text(item.session),
  };
}

/** The reply of `agent.descendants`, or undefined when it is not the documented shape. */
export function descendantsReply(value: unknown): DescendantsReply | undefined {
  const reply = object(value);
  if (!reply || !Array.isArray(reply.descendants)) return undefined;
  const descendants = reply.descendants.map(node);
  if (descendants.some((item) => item === undefined)) return undefined;
  let target: DescendantTarget | undefined;
  if (reply.target !== undefined) {
    const item = node(reply.target);
    const raw = object(reply.target);
    const owner = object(raw?.owner);
    if (!item || !raw) return undefined;
    target = {
      terminal: item.terminal,
      name: item.name,
      state: item.state,
      status: item.status,
      exited: item.exited,
      pid: item.pid,
      session: item.session,
      owner:
        owner && text(owner.terminal) && text(owner.session)
          ? { terminal: owner.terminal as string, session: owner.session as string }
          : null,
      orphan: item.orphan,
    };
  }
  return { ...(target && { target }), descendants: descendants as DescendantNode[] };
}

export const isLive = (item: { state: TerminalState }) => item.state !== "finished";

/**
 * What closing the target's subtree does with each live descendant. A tamed helper belongs to whoever
 * started it, and its own helpers stay with it: it is released, and nothing below it is touched.
 * `close` is ordered deepest first.
 */
export function cascadePlan(reply: DescendantsReply): {
  close: DescendantNode[];
  release: DescendantNode[];
} {
  const byTerminal = new Map(reply.descendants.map((item) => [item.terminal, item]));
  const pruned = (item: DescendantNode) => {
    let parent = item.parent ? byTerminal.get(item.parent) : undefined;
    for (let step = 0; parent && step <= byTerminal.size; step++) {
      if (parent.relation === "tamed") return true;
      parent = parent.parent ? byTerminal.get(parent.parent) : undefined;
    }
    return false;
  };
  const live = reply.descendants.filter((item) => isLive(item) && !pruned(item));
  const depth = (item: DescendantNode) => item.depth ?? 0;
  return {
    close: live
      .filter((item) => item.relation !== "tamed")
      .sort((a, b) => depth(b) - depth(a) || a.terminal.localeCompare(b.terminal)),
    release: live
      .filter((item) => item.relation === "tamed")
      .sort((a, b) => depth(b) - depth(a) || a.terminal.localeCompare(b.terminal)),
  };
}

/** The live descendants that make a plain delete of the target refused. */
export function blockers(reply: DescendantsReply): DescendantNode[] {
  const plan = cascadePlan(reply);
  return [...plan.close, ...plan.release].sort(
    (a, b) => (a.depth ?? 0) - (b.depth ?? 0) || a.terminal.localeCompare(b.terminal),
  );
}

export function nodeLine(item: DescendantNode): string {
  const parts = [
    item.terminal,
    oneLine(item.name || item.terminal),
    item.exited ? "Pi gone" : (item.status ?? item.state),
  ];
  if (item.depth !== null) parts.push(`depth ${item.depth}`);
  parts.push(item.relation);
  if (item.orphan) parts.push(`orphan of ${item.parent ?? "unknown"}`);
  return parts.join(" · ");
}

/** The tree below `source` as a listing, finished agents included. */
export function subtreeText(reply: DescendantsReply): string {
  if (!reply.descendants.length) return "No descendants.";
  return reply.descendants
    .slice()
    .sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0) || a.terminal.localeCompare(b.terminal))
    .map(
      (item) =>
        `${"  ".repeat(Math.max(0, (item.depth ?? 1) - 1))}${nodeLine(item)}${isLive(item) ? "" : " · finished"}`,
    )
    .join("\n");
}
