import { AgentDataError, type AgentDataEffect } from "#agent-data/errors.ts";
import { checkOneLine, invalid, normalizeTaskId } from "#agent-data/identifiers.ts";
import {
  STATUS_TYPES,
  type NewTask,
  type Receipt,
  type StatusType,
  type Task,
  type TaskComment,
  type TaskFilter,
  type TaskPage,
  type TaskProvider,
  type TaskUpdate,
} from "#agent-data/providers.ts";

/** What one backend operation of pi-agent-linear answered; `data` is its parsed JSON. */
export interface LinearReceipt {
  readonly effect: AgentDataEffect;
  readonly data?: unknown;
  /** A pi-agent-linear failure code such as `LINEAR_NOT_FOUND`. */
  readonly error?: string;
}

/**
 * The narrow port to pi-agent-linear: its closed catalog of backend operations (`get_issue`,
 * `list_issues`, `save_issue`, `list_comments`, `save_comment`). The provider owns no API code of
 * its own.
 */
export interface LinearOperations {
  invoke(
    operation: string,
    input: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<LinearReceipt>;
}

export interface LinearTaskOptions {
  readonly operations: LinearOperations;
  /** The team name or key that owns new tasks and bounds listing and search. */
  readonly team: string;
  readonly project?: string;
}

/** How long a read of the team's statuses is reused. */
const STATUS_TYPES_TTL_MS = 10 * 60_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 250;
const MAX_LABELS = 50;
const COMMENT_PAGES = 20;
const FIELDS = [
  "id",
  "title",
  "description",
  "status",
  "labels",
  "assignee",
  "createdAt",
  "updatedAt",
  "url",
];

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isStatusType(value: string): value is StatusType {
  return (STATUS_TYPES as readonly string[]).includes(value);
}

function malformed(): AgentDataError {
  return new AgentDataError(
    "AGENT_DATA_REQUEST_FAILED",
    "Linear answered with an unexpected shape.",
  );
}

function labelsOf(value: readonly string[] | undefined): string[] {
  const labels = [...(value ?? [])];
  if (labels.length > MAX_LABELS) throw invalid(`A task has at most ${MAX_LABELS} labels.`);
  for (const label of labels) checkOneLine("A label", label, 100);
  return [...new Set(labels)];
}

function toTask(value: unknown): Task {
  const issue = object(value);
  if (
    !issue ||
    typeof issue.id !== "string" ||
    typeof issue.title !== "string" ||
    typeof issue.status !== "string" ||
    typeof issue.createdAt !== "string" ||
    typeof issue.updatedAt !== "string"
  )
    throw malformed();
  const labels = Array.isArray(issue.labels)
    ? issue.labels.filter((label): label is string => typeof label === "string")
    : [];
  const version = Date.parse(issue.updatedAt);
  if (Number.isNaN(version)) throw malformed();
  return {
    id: normalizeTaskId(issue.id),
    title: issue.title,
    status: issue.status,
    description: typeof issue.description === "string" ? issue.description : "",
    labels,
    ...(typeof issue.assignee === "string" && issue.assignee ? { assignee: issue.assignee } : {}),
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    version,
    ...(typeof issue.url === "string" ? { url: issue.url } : {}),
  };
}

function toComment(value: unknown): TaskComment {
  const comment = object(value);
  const author = object(comment?.author);
  if (
    !comment ||
    typeof comment.id !== "string" ||
    typeof comment.body !== "string" ||
    typeof comment.createdAt !== "string"
  )
    throw malformed();
  return {
    id: comment.id,
    author: typeof author?.name === "string" ? author.name : "unknown",
    body: comment.body,
    createdAt: comment.createdAt,
  };
}

/**
 * Tasks as Linear issues, through pi-agent-linear's operation backend. The task identifier is the
 * issue identifier (`LPT-12`). Differences from a local provider:
 *
 * - Linear assigns identifiers, so `create` needs the team from the config.
 * - `version` is the issue's update time in milliseconds. Linear has no atomic compare-and-swap:
 *   `expectedVersion` is checked against a read just before the save.
 * - A comment is posted as the connection's Linear user; its `author` argument is ignored.
 * - `query` searches Linear's own issue search (title and description).
 */
export class LinearTaskProvider implements TaskProvider {
  private readonly operations: LinearOperations;
  private readonly team: string;
  private readonly project: string | undefined;

  constructor(options: LinearTaskOptions) {
    this.operations = options.operations;
    this.team = options.team;
    this.project = options.project;
  }

  /** Run an operation and return its data; `subject` names the task whose absence is a not-found. */
  private async call(
    operation: string,
    input: Record<string, unknown>,
    subject?: string,
  ): Promise<unknown> {
    const receipt = await this.operations.invoke(operation, input);
    if (receipt.effect === "applied" && !receipt.error) return receipt.data;
    const code = receipt.error ?? "";
    if (
      subject !== undefined &&
      receipt.effect === "not-applied" &&
      (!code || code === "LINEAR_NOT_FOUND")
    )
      throw new AgentDataError("AGENT_DATA_TASK_NOT_FOUND", `Task ${subject} does not exist.`);
    if (/AUTH|PERMISSION/u.test(code))
      throw new AgentDataError(
        "AGENT_DATA_UNAUTHORIZED",
        `Linear refused: ${code}.`,
        receipt.effect,
      );
    if (/NOT_CONFIGURED|AXI_NOT_FOUND/u.test(code))
      throw new AgentDataError("AGENT_DATA_NOT_CONFIGURED", `Linear is not set up: ${code}.`);
    if (
      receipt.effect === "unknown" ||
      /TIMEOUT|RATE_LIMIT|FAILED|UNAVAILABLE|CAPABILITIES_UNKNOWN/u.test(code)
    )
      throw new AgentDataError(
        "AGENT_DATA_UNAVAILABLE",
        `Linear did not answer: ${code || "unknown effect"}.`,
        receipt.effect,
      );
    throw new AgentDataError(
      "AGENT_DATA_REQUEST_FAILED",
      `Linear rejected ${operation}: ${code || "no reason"}.`,
      receipt.effect,
    );
  }

  private async fetch(taskId: string): Promise<Task> {
    const data = await this.call("get_issue", { id: taskId }, taskId);
    const issue = object(data)?.issue ?? data;
    return toTask(issue);
  }

  async create(input: NewTask): Promise<Receipt & { task: Task }> {
    const title = checkOneLine("The title", input.title);
    if (input.status !== undefined) checkOneLine("The status", input.status, 100);
    if (input.assignee !== undefined) checkOneLine("The assignee", input.assignee, 100);
    const labels = labelsOf(input.labels);
    const data = await this.call("save_issue", {
      title,
      team: this.team,
      ...(this.project ? { project: this.project } : {}),
      ...(input.description ? { description: input.description } : {}),
      ...(input.status === undefined ? {} : { state: input.status }),
      ...(labels.length ? { labels } : {}),
      ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
    });
    return { task: toTask(object(data)?.issue ?? data) };
  }

  /** The task with the category of its status, which Linear keeps per team and status name. */
  async get(taskId: string): Promise<Task> {
    const task = await this.fetch(normalizeTaskId(taskId));
    const statusType = await this.statusTypeOf(task.status);
    return statusType ? { ...task, statusType } : task;
  }

  private statusTypes:
    | { readonly readAt: number; readonly byName: Map<string, StatusType> }
    | undefined;

  /**
   * The category of a status name from the team's workflow, or undefined when Linear cannot say:
   * a failed read is not an answer, and the caller then falls back to the name.
   */
  private async statusTypeOf(name: string): Promise<StatusType | undefined> {
    const cached = this.statusTypes;
    if (!cached || Date.now() - cached.readAt >= STATUS_TYPES_TTL_MS) {
      try {
        const receipt = await this.operations.invoke("list_issue_statuses", { team: this.team });
        if (receipt.effect !== "applied" || receipt.error)
          return cached?.byName.get(name.toLowerCase());
        const byName = new Map<string, StatusType>();
        const data = object(receipt.data);
        const rows = Array.isArray(receipt.data)
          ? receipt.data
          : (data?.statuses ?? data?.issueStatuses ?? data?.nodes);
        for (const row of Array.isArray(rows) ? rows : []) {
          const status = object(row);
          const type = typeof status?.type === "string" ? status.type.toLowerCase() : "";
          if (typeof status?.name === "string" && isStatusType(type))
            byName.set(status.name.toLowerCase(), type);
        }
        this.statusTypes = { readAt: Date.now(), byName };
      } catch {
        return cached?.byName.get(name.toLowerCase());
      }
    }
    return this.statusTypes?.byName.get(name.toLowerCase());
  }

  async update(
    taskId: string,
    changes: TaskUpdate,
    options: { readonly expectedVersion?: number } = {},
  ): Promise<Receipt & { task: Task }> {
    const id = normalizeTaskId(taskId);
    if (changes.title !== undefined) checkOneLine("The title", changes.title);
    if (changes.status !== undefined) checkOneLine("The status", changes.status, 100);
    if (typeof changes.assignee === "string") checkOneLine("The assignee", changes.assignee, 100);
    const labels = changes.labels === undefined ? undefined : labelsOf(changes.labels);
    const current = await this.fetch(id);
    if (options.expectedVersion !== undefined && options.expectedVersion !== current.version) {
      throw new AgentDataError(
        "AGENT_DATA_CONFLICT",
        `Task ${id} is at version ${current.version}, not ${options.expectedVersion}.`,
      );
    }
    const save: Record<string, unknown> = { id };
    if (changes.title !== undefined && changes.title !== current.title) save.title = changes.title;
    if (changes.description !== undefined && changes.description !== current.description)
      save.description = changes.description;
    if (
      changes.status !== undefined &&
      changes.status.toLowerCase() !== current.status.toLowerCase()
    )
      save.state = changes.status;
    if (labels !== undefined && labels.join("\n") !== current.labels.join("\n"))
      save.labels = labels;
    if (changes.assignee !== undefined && (changes.assignee ?? undefined) !== current.assignee)
      save.assignee = changes.assignee;
    if (Object.keys(save).length === 1) return { task: current };
    const data = await this.call("save_issue", save, id);
    return { task: toTask(object(data)?.issue ?? data) };
  }

  async list(filter: TaskFilter = {}): Promise<TaskPage> {
    const limit = Math.min(Math.max(Math.trunc(filter.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
    const data = object(
      await this.call("list_issues", {
        team: this.team,
        ...(this.project ? { project: this.project } : {}),
        limit,
        orderBy: "createdAt",
        fields: FIELDS,
        ...(filter.status === undefined ? {} : { state: filter.status }),
        ...(filter.label === undefined ? {} : { label: filter.label }),
        ...(filter.assignee === undefined ? {} : { assignee: filter.assignee }),
        ...(filter.query?.trim() ? { query: filter.query.trim() } : {}),
        ...(filter.cursor === undefined ? {} : { cursor: filter.cursor }),
      }),
    );
    if (!data || !Array.isArray(data.issues)) throw malformed();
    const tasks = data.issues.map(toTask);
    const next = data.hasNextPage === true && typeof data.cursor === "string" ? data.cursor : "";
    return { tasks, ...(next ? { nextCursor: next } : {}) };
  }

  async search(query: string, options: { readonly limit?: number } = {}): Promise<readonly Task[]> {
    return (await this.list({ query, limit: options.limit ?? 20 })).tasks;
  }

  async comments(taskId: string): Promise<readonly TaskComment[]> {
    const id = normalizeTaskId(taskId);
    const comments: TaskComment[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < COMMENT_PAGES; page++) {
      const data = object(
        await this.call(
          "list_comments",
          { issueId: id, limit: MAX_LIMIT, orderBy: "createdAt", ...(cursor ? { cursor } : {}) },
          id,
        ),
      );
      if (!data || !Array.isArray(data.comments)) throw malformed();
      comments.push(...data.comments.map(toComment));
      if (data.hasNextPage !== true || typeof data.cursor !== "string") break;
      cursor = data.cursor;
    }
    return comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async addComment(
    taskId: string,
    input: { readonly body: string; readonly author: string },
  ): Promise<Receipt & { comment: TaskComment }> {
    const id = normalizeTaskId(taskId);
    checkOneLine("The author", input.author, 100);
    if (typeof input.body !== "string" || !input.body.trim())
      throw invalid("A comment needs text.");
    const data = await this.call("save_comment", { issueId: id, body: input.body }, id);
    return { comment: toComment(data) };
  }
}
