import type { Milestone, Task } from "#agent-data/providers.ts";
import { issueSource, sectionSource } from "./address.ts";
import { formatCard, shortTime } from "./format.ts";

/** At most this many characters of State go into the context; the rest stays at its address. */
export const STATE_LIMIT = 30_000;
const DESCRIPTION_LIMIT = 6000;
const MILESTONE_LIMIT = 1500;
/** How many of the latest milestones are restored. */
export const BOUND_MILESTONES = 5;

/** One piece of the restored context: its value, or the code of the failure that kept it out. */
export type Part<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string };

export interface BoundState {
  readonly body: string;
  readonly version: number;
  /** The body was cut at STATE_LIMIT. */
  readonly truncated: boolean;
}

/** What a bound session gets back after a compaction. Every part fails on its own. */
export interface BoundContext {
  readonly identifier: string;
  /** Absent when the project's tasks domain stays with the Linear extension. */
  readonly card?: Part<Task>;
  readonly state: Part<BoundState>;
  readonly milestones: Part<readonly Milestone[]>;
}

function capped(text: string, limit: number, address: string): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit).trimEnd()}\n[Cut here: ${text.length - limit} more characters. Read ${address} for the rest.]`;
}

function unavailable(address: string, code: string): string {
  return `Could not be read (${code}). Read ${address} yourself before you rely on it.`;
}

/** The text of the custom message that puts a bound task back into the context. */
export function formatBoundContext(context: BoundContext): string {
  const { identifier } = context;
  const base = issueSource(identifier);
  const lines = [
    `Compaction removed earlier messages. This session is bound to task ${identifier}; its current card, State and latest milestones follow, read from the project's task providers just now. Continue from them. The task's other data is at ${base}.`,
    "",
  ];
  if (!context.card) {
    lines.push(
      `# ${identifier}`,
      "The project's config gives no task card to task://. Read the task where its tracker holds it.",
    );
  } else if (context.card.ok) {
    const task = context.card.value;
    lines.push(
      formatCard({
        ...task,
        description: capped(task.description, DESCRIPTION_LIMIT, `${base}/description`),
      }),
    );
  } else {
    lines.push(`# ${identifier} card`, unavailable(base, context.card.code));
  }

  const stateSource = sectionSource(identifier, "state");
  lines.push("");
  if (context.state.ok) {
    const { body, version, truncated } = context.state.value;
    lines.push(
      `## State (${stateSource}${version > 0 ? `, v${version}` : ""})`,
      body.trim()
        ? truncated
          ? `${body}\n[Cut here. Read ${stateSource} for the rest, and read it before you rewrite it.]`
          : body.trimEnd()
        : `Not written yet. Write ${stateSource} to create it.`,
    );
  } else {
    lines.push(`## State (${stateSource})`, unavailable(stateSource, context.state.code));
  }

  lines.push("", `## Latest milestones (${base}/milestones)`);
  if (!context.milestones.ok)
    lines.push(unavailable(`${base}/milestones`, context.milestones.code));
  else if (context.milestones.value.length === 0) lines.push("None yet.");
  else
    for (const milestone of context.milestones.value)
      lines.push(
        `### #${milestone.id} · ${shortTime(milestone.createdAt)} · ${milestone.author}`,
        capped(milestone.body, MILESTONE_LIMIT, `${base}/milestones`),
      );
  return lines.join("\n");
}
