import { addressLines } from "#agent-data/address-lines.ts";
import { AgentDataError } from "#agent-data/errors.ts";
import type {
  NewTask,
  Task,
  TaskComment,
  TaskFilter,
  TaskPage,
  TaskProvider,
  TaskUpdate,
} from "#agent-data/providers.ts";
import {
  type FieldAddress,
  issueSource,
  listSource,
  type CardField,
  type TaskAddress,
} from "./address.ts";
import { formatComments, formatTaskList } from "./format.ts";
import type { TaskStateCall, TaskStateStores } from "./service.ts";
import { MAX_QUERY_TASKS, NEW_TASK_FORM, taskError } from "./task-error.ts";

const CREATE_KEYS = new Set(["title", "description", "status", "labels", "assignee"]);

/** A task field as the text of its file. */
export function fieldText(task: Task, field: CardField): string {
  const texts: Record<CardField, () => string> = {
    title: () => task.title,
    status: () => task.status,
    assignee: () => task.assignee ?? "",
    description: () => task.description,
    labels: () => task.labels.map((label) => `${label}\n`).join(""),
  };
  return texts[field]();
}

function withoutFinalNewline(text: string): string {
  return text.replace(/\r?\n$/u, "");
}

/** The change a write of `text` to a field file makes. */
export function fieldChange(field: CardField, text: string): TaskUpdate {
  const changes: Record<CardField, () => TaskUpdate> = {
    title: () => ({ title: withoutFinalNewline(text) }),
    status: () => ({ status: withoutFinalNewline(text) }),
    assignee: () => ({ assignee: withoutFinalNewline(text).trim() || null }),
    description: () => ({ description: text }),
    labels: () => ({
      labels: text
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean),
    }),
  };
  return changes[field]();
}

/** Parse the JSON object written to `task://new`. */
export function parseNewTask(content: string, source: string): NewTask {
  const invalid = () => taskError("TASK_INVALID_FIELD", source, { reason: NEW_TASK_FORM });
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw invalid();
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const input = value as Record<string, unknown>;
  const { title, description, status, labels, assignee } = input;
  if (
    Object.keys(input).some((key) => !CREATE_KEYS.has(key)) ||
    typeof title !== "string" ||
    (description !== undefined && typeof description !== "string") ||
    (status !== undefined && typeof status !== "string") ||
    (assignee !== undefined && typeof assignee !== "string") ||
    (labels !== undefined &&
      (!Array.isArray(labels) || !labels.every((label) => typeof label === "string")))
  )
    throw invalid();
  return {
    title,
    ...(description === undefined ? {} : { description }),
    ...(status === undefined ? {} : { status }),
    ...(labels === undefined ? {} : { labels }),
    ...(assignee === undefined ? {} : { assignee }),
  };
}

export interface SavedField {
  readonly version: number;
  readonly unchanged: boolean;
  /** What the provider did not save, in words for the agent. */
  readonly incomplete?: string;
}

/**
 * Task card operations of one Pi process on the project's task provider: fields edited like
 * files, comments, creation, listing and search. A whole write of a description replaces only the
 * version this session last read or saved, as with sections.
 */
export class TaskCards {
  private readonly stores: (cwd: string) => Promise<TaskStateStores>;
  private readonly author: () => string;
  private readonly observed = new Map<string, number>();

  constructor(stores: (cwd: string) => Promise<TaskStateStores>, author: () => string) {
    this.stores = stores;
    this.author = author;
  }

  resetSession(): void {
    this.observed.clear();
  }

  private async open(
    call: TaskStateCall,
    source: string,
  ): Promise<{ readonly key: string; readonly tasks: TaskProvider }> {
    call.signal?.throwIfAborted();
    const stores = await this.stores(call.cwd);
    if (!stores.tasks) throw taskError("TASK_PROVIDER_NOT_CONFIGURED", source);
    return { key: stores.key, tasks: stores.tasks };
  }

  /** The provider's refusal of a value as a code that names the problem. */
  private static refusal(error: unknown, source: string): unknown {
    return error instanceof AgentDataError && error.code === "AGENT_DATA_INVALID_ARGUMENT"
      ? taskError("TASK_INVALID_FIELD", source, { effect: error.effect })
      : error;
  }

  private observedKey(key: string, source: string): string {
    return `${key}\u0000${source}`;
  }

  /** Whether this address is the one whole write needs a prior read for. */
  private static guarded(address: FieldAddress): boolean {
    return address.field === "description";
  }

  async readField(
    call: TaskStateCall,
    address: FieldAddress,
    options: { observe: boolean },
  ): Promise<{ text: string; version: number }> {
    const { key, tasks } = await this.open(call, address.source);
    const task = await tasks.get(address.identifier);
    if (options.observe) this.observed.set(this.observedKey(key, address.source), task.version);
    return { text: fieldText(task, address.field), version: task.version };
  }

  private async update(
    call: TaskStateCall,
    address: FieldAddress,
    text: string,
    expectedVersion: number | undefined,
  ): Promise<SavedField> {
    const { key, tasks } = await this.open(call, address.source);
    try {
      const saved = await tasks.update(
        address.identifier,
        fieldChange(address.field, text),
        expectedVersion === undefined ? {} : { expectedVersion },
      );
      this.observed.set(this.observedKey(key, address.source), saved.task.version);
      // A change that alters nothing keeps the version.
      return {
        version: saved.task.version,
        unchanged:
          !saved.incomplete &&
          expectedVersion !== undefined &&
          saved.task.version === expectedVersion,
        ...(saved.incomplete ? { incomplete: saved.incomplete } : {}),
      };
    } catch (error) {
      throw TaskCards.refusal(error, address.source);
    }
  }

  /** Save an edit computed on the field text read at `baseVersion`. */
  saveEdit(
    call: TaskStateCall,
    address: FieldAddress,
    text: string,
    baseVersion: number,
  ): Promise<SavedField> {
    return this.update(call, address, text, baseVersion);
  }

  /** Replace a whole field. A description needs a prior read in this session. */
  async writeWhole(call: TaskStateCall, address: FieldAddress, text: string): Promise<SavedField> {
    if (!TaskCards.guarded(address)) return this.update(call, address, text, undefined);
    const { key } = await this.open(call, address.source);
    const seen = this.observed.get(this.observedKey(key, address.source));
    if (seen === undefined) throw taskError("TASK_MEMORY_READ_FIRST", address.source);
    return this.update(call, address, text, seen);
  }

  async create(
    call: TaskStateCall,
    source: string,
    content: string,
  ): Promise<{ task: Task; incomplete?: string }> {
    const { tasks } = await this.open(call, source);
    const input = parseNewTask(content, source);
    try {
      return await tasks.create(input);
    } catch (error) {
      throw TaskCards.refusal(error, source);
    }
  }

  /** One page of tasks, newest first. */
  async page(call: TaskStateCall, source: string, filter: TaskFilter): Promise<TaskPage> {
    const { tasks } = await this.open(call, source);
    try {
      return await tasks.list(filter);
    } catch (error) {
      throw TaskCards.refusal(error, source);
    }
  }

  async list(
    call: TaskStateCall,
    address: Extract<TaskAddress, { kind: "list" }>,
  ): Promise<string> {
    const { query, limit, cursor } = address.filter;
    if (query !== undefined && limit === undefined && cursor === undefined)
      return this.texts(call, address);
    const page = await this.page(call, address.source, address.filter);
    const next = page.nextCursor
      ? { source: listSource({ ...address.filter, cursor: page.nextCursor }) }
      : undefined;
    return formatTaskList(page.tasks, next, "No tasks match.");
  }

  /** The complete titles and descriptions of the tasks that a query finds, each line with its address. */
  private async texts(
    call: TaskStateCall,
    { filter, source }: Extract<TaskAddress, { kind: "list" }>,
  ): Promise<string> {
    const page = await this.page(call, source, { ...filter, limit: MAX_QUERY_TASKS });
    if (page.nextCursor !== undefined) throw taskError("TASK_QUERY_TOO_BROAD", source);
    return page.tasks
      .flatMap((task) =>
        (["title", "description"] as const).map((field) =>
          addressLines(
            `${issueSource(task.id)}/${field}`,
            field === "description" && task.descriptionCut
              ? `${task.description}… (cut, read ${issueSource(task.id)}/description)`
              : task[field],
          ),
        ),
      )
      .join("");
  }

  async comments(call: TaskStateCall, identifier: string, source: string): Promise<string> {
    const { tasks } = await this.open(call, source);
    return formatComments(identifier, await tasks.comments(identifier));
  }

  async addComment(
    call: TaskStateCall,
    identifier: string,
    source: string,
    content: string,
  ): Promise<TaskComment> {
    const { tasks } = await this.open(call, source);
    try {
      return (await tasks.addComment(identifier, { body: content, author: this.author() })).comment;
    } catch (error) {
      throw TaskCards.refusal(error, source);
    }
  }
}
