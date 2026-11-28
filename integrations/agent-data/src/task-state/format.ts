import type {
  Milestone,
  MirrorReport,
  MirrorStatus,
  RevisionMeta,
  SectionMeta,
  Task,
  TaskComment,
} from "#agent-data/providers.ts";
import { issueSource, sectionSource } from "./address.ts";

/** `2026-11-19T12:16:03.966184+00:00` -> `2026-11-19 12:16 UTC` */
export function shortTime(value: string | null | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function syncStatus(meta: Pick<SectionMeta, "version" | "mirroredVersion">): string {
  if (meta.mirroredVersion === null || meta.mirroredVersion === undefined)
    return "not mirrored yet";
  return meta.mirroredVersion >= meta.version
    ? "mirrored"
    : `mirrored v${meta.mirroredVersion}, newer pending`;
}

/** What the task provider knows about a task, for the overview. */
export interface CardView {
  /** Undefined when the task has no card, or the provider could not be asked (see `problem`). */
  readonly task?: Task | undefined;
  /** The latest comments, oldest first. */
  readonly comments: readonly TaskComment[];
  /** Why there is no card; shown instead of it. */
  readonly problem?: string | undefined;
}

const LATEST_COMMENTS = 5;

/** The card block of the overview: title, fields and description. */
export function formatCard(task: Task): string {
  const base = issueSource(task.id);
  const facts = [
    `Status: ${task.status}`,
    `Assignee: ${task.assignee ?? "none"}`,
    `Labels: ${task.labels.length ? task.labels.join(", ") : "none"}`,
  ];
  const lines = [
    `# ${task.id} ${task.title}`,
    facts.join(" · "),
    `Created ${shortTime(task.createdAt)} · Updated ${shortTime(task.updatedAt)}${task.url ? ` · ${task.url}` : ""}`,
    `Edit like files: ${base}/title, ${base}/status, ${base}/labels, ${base}/assignee, ${base}/description. Comments: ${base}/comments.`,
    "",
    "## Description",
    task.description.trim() ? task.description.trimEnd() : "None yet.",
  ];
  return lines.join("\n");
}

function formatCommentLine(comment: TaskComment): string {
  return `- ${shortTime(comment.createdAt)} ${comment.author}: ${firstLine(comment.body)}`;
}

export function formatComments(identifier: string, comments: readonly TaskComment[]): string {
  if (comments.length === 0)
    return `${identifier} has no comments yet. Write ${issueSource(identifier)}/comments/new to add one.`;
  const blocks = comments.map(
    (comment) => `## ${shortTime(comment.createdAt)} · ${comment.author}\n${comment.body}`,
  );
  return [`Comments of ${identifier}, oldest first:`, "", blocks.join("\n\n")].join("\n");
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

/** The tasks of a list or search, newest first, each with its address. */
export function formatTaskList(
  tasks: readonly Task[],
  next: { readonly source: string } | undefined,
  empty: string,
): string {
  if (tasks.length === 0) return empty;
  const lines = tasks.map((task) => {
    const extra = [
      task.labels.length ? `labels: ${task.labels.join(", ")}` : "",
      task.assignee ? `assignee: ${task.assignee}` : "",
    ].filter(Boolean);
    return `- ${issueSource(task.id)} [${task.status}] ${oneLine(task.title)}${extra.length ? ` (${extra.join("; ")})` : ""}`;
  });
  return [
    `${tasks.length} task(s), newest first:`,
    ...lines,
    ...(next ? ["", `More: ${next.source}`] : []),
  ].join("\n");
}

export function formatOverview(
  identifier: string,
  mirror: MirrorStatus | undefined,
  sections: readonly SectionMeta[],
  milestones: readonly Milestone[],
  card?: CardView,
): string {
  const base = issueSource(identifier);
  const lines = card?.task
    ? [formatCard(card.task), "", "## Task memory"]
    : [`# ${identifier} task memory`];
  if (card?.problem) lines.push(card.problem);
  if (!card && !mirror && sections.length === 0 && milestones.length === 0) {
    lines.push(
      "",
      "No task memory yet.",
      `Write ${sectionSource(identifier, "state")} to create the State section, or ${base}/milestones/new to add a milestone.`,
    );
    return lines.join("\n");
  }
  if (mirror?.url) lines.push(`Linear: ${mirror.url}`);
  if (mirror)
    lines.push(
      `Linear mirror: last sync ${shortTime(mirror.lastSyncAt)}${mirror.lastSyncError ? `, error: ${mirror.lastSyncError}` : ""}`,
    );
  lines.push("", "## Sections");
  if (sections.length === 0)
    lines.push(`None yet. Write ${sectionSource(identifier, "state")} to create one.`);
  for (const meta of sections) {
    const status = meta.mirroredVersion === undefined ? "" : `, ${syncStatus(meta)}`;
    lines.push(
      `- ${sectionSource(identifier, meta.name)}: v${meta.version}, ${meta.length} chars, updated ${shortTime(meta.updatedAt)} by ${meta.updatedBy}${status}`,
    );
  }
  lines.push("", `## Latest milestones (${base}/milestones)`);
  if (milestones.length === 0) lines.push("None yet.");
  for (const milestone of milestones)
    lines.push(`- ${shortTime(milestone.createdAt)}: ${firstLine(milestone.body)}`);
  lines.push(
    "",
    mirror
      ? `Add a milestone at ${base}/milestones/new. Write ${base}/sync to mirror pending changes to Linear now.`
      : `Add a milestone at ${base}/milestones/new.`,
  );
  if (card?.task) {
    lines.push("", `## Latest comments (${base}/comments)`);
    if (card.comments.length === 0) lines.push("None yet.");
    for (const comment of card.comments.slice(-LATEST_COMMENTS))
      lines.push(formatCommentLine(comment));
  }
  return lines.join("\n");
}

export function formatHistory(
  identifier: string,
  section: string,
  revisions: readonly RevisionMeta[],
): string {
  const source = sectionSource(identifier, section);
  if (revisions.length === 0) return `${source} has no versions yet.`;
  return [
    `Versions of ${source}, newest first:`,
    ...revisions.map(
      (revision) =>
        `- ${source}/v${revision.version}: ${shortTime(revision.updatedAt)}, ${revision.updatedBy}, ${revision.length} chars`,
    ),
  ].join("\n");
}

export function formatMilestones(
  identifier: string,
  milestones: readonly Milestone[],
  limit: number,
): string {
  if (milestones.length === 0)
    return `${identifier} has no milestones yet. Write ${issueSource(identifier)}/milestones/new to add one.`;
  const header =
    milestones.length >= limit
      ? `Latest ${milestones.length} milestones of ${identifier}, oldest first:`
      : `Milestones of ${identifier}, oldest first:`;
  const blocks = milestones.map((milestone) => {
    const mirrored =
      milestone.mirrored === undefined
        ? ""
        : ` · ${milestone.mirrored ? "mirrored" : "not mirrored yet"}`;
    return `## #${milestone.id} · ${shortTime(milestone.createdAt)} · ${milestone.author}${mirrored}\n${milestone.body}`;
  });
  return [header, "", blocks.join("\n\n")].join("\n");
}

function firstLine(value: string): string {
  const line = value.split("\n", 1)[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

export function syncSummary(identifier: string, report: MirrorReport): string {
  const parts = [
    `${report.commentsCreated} comment(s) created`,
    `${report.commentsUpdated} updated`,
    `${report.milestoneBatches} milestone batch(es) posted`,
    `${report.attachments} link(s) attached`,
  ];
  const lines = [`Mirrored ${identifier} to Linear: ${parts.join(", ")}.`];
  if (report.errors.length > 0)
    lines.push(
      `Linear sync reported errors; pending changes stay queued for the next run:`,
      ...report.errors.map((error) => `- ${error}`),
    );
  return lines.join("\n");
}
