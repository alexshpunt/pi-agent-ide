import { AgentDataError } from "#agent-data/errors.ts";
import {
  checkOneLine,
  invalid,
  normalizeTaskId,
  parseTaskId,
  TASK_PREFIX,
} from "#agent-data/identifiers.ts";
import type {
  NewTask,
  Receipt,
  Task,
  TaskComment,
  TaskFilter,
  TaskPage,
  TaskProvider,
  TaskUpdate,
} from "#agent-data/providers.ts";
import {
  formatDocument,
  integerField,
  optionalStringField,
  parseMarkdown,
  stringField,
  stringListField,
} from "#agent-data/storage/documents.ts";
import type { LocalStore } from "./store.ts";

const DEFAULT_STATUS = "Backlog";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MAX_LABELS = 50;

export const TASKS_FOLDER = "tasks";
export const taskFolder = (taskId: string): string => `${TASKS_FOLDER}/${taskId}`;
const cardPath = (taskId: string): string => `${taskFolder(taskId)}/task.md`;
const commentsFolder = (taskId: string): string => `${taskFolder(taskId)}/comments`;
const commentPath = (taskId: string, number: number): string =>
  `${commentsFolder(taskId)}/${String(number).padStart(6, "0")}.md`;

function labelsOf(value: readonly string[] | undefined): string[] {
  const labels = [...(value ?? [])];
  if (labels.length > MAX_LABELS) throw invalid(`A task has at most ${MAX_LABELS} labels.`);
  for (const label of labels) checkOneLine("A label", label, 100);
  return [...new Set(labels)];
}

function toDocument(task: Task): string {
  return formatDocument(
    {
      id: task.id,
      title: task.title,
      status: task.status,
      labels: task.labels,
      ...(task.assignee === undefined ? {} : { assignee: task.assignee }),
      created_at: task.createdAt,
      updated_at: task.updatedAt,
      version: task.version,
    },
    task.description,
  );
}

function parseCard(text: string, file: string): Task {
  const { data, body } = parseMarkdown(text, file);
  const assignee = optionalStringField(data, "assignee", file);
  return {
    id: stringField(data, "id", file),
    title: stringField(data, "title", file),
    status: stringField(data, "status", file),
    description: body,
    labels: stringListField(data, "labels", file),
    ...(assignee === undefined ? {} : { assignee }),
    createdAt: stringField(data, "created_at", file),
    updatedAt: stringField(data, "updated_at", file),
    version: integerField(data, "version", file),
  };
}

function matches(task: Task, filter: TaskFilter): boolean {
  if (filter.status !== undefined && task.status.toLowerCase() !== filter.status.toLowerCase())
    return false;
  if (
    filter.label !== undefined &&
    !task.labels.some((label) => label.toLowerCase() === filter.label?.toLowerCase())
  ) {
    return false;
  }
  if (filter.assignee !== undefined && task.assignee !== filter.assignee) return false;
  const words = (filter.query ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return true;
  const text = [task.id, task.title, task.description, ...task.labels].join("\n").toLowerCase();
  return words.every((word) => text.includes(word));
}

/** Tasks as Markdown files with front matter: `tasks/<ID>/task.md` and `tasks/<ID>/comments/<n>.md`. */
export class LocalTaskProvider implements TaskProvider {
  readonly prefix: string;
  private readonly store: LocalStore;

  constructor(store: LocalStore, options: { readonly prefix: string }) {
    this.store = store;
    if (!TASK_PREFIX.test(options.prefix)) {
      throw new AgentDataError(
        "AGENT_DATA_CONFIG_INVALID",
        "The task prefix is 1 to 10 upper case letters and digits and starts with a letter.",
      );
    }
    this.prefix = options.prefix;
  }

  private async card(taskId: string): Promise<Task> {
    const text = await this.store.read(cardPath(taskId));
    if (text === undefined) {
      throw new AgentDataError("AGENT_DATA_TASK_NOT_FOUND", `Task ${taskId} does not exist.`);
    }
    return parseCard(text, cardPath(taskId));
  }

  async create(input: NewTask): Promise<Receipt & { task: Task }> {
    const title = checkOneLine("The title", input.title);
    const status = checkOneLine("The status", input.status ?? DEFAULT_STATUS, 100);
    if (input.assignee !== undefined) checkOneLine("The assignee", input.assignee, 100);
    const labels = labelsOf(input.labels);
    return this.store.transaction(async () => {
      let highest = 0;
      for (const name of await this.store.names(TASKS_FOLDER)) {
        const parsed = /^([A-Z][A-Z0-9]*)-([1-9]\d*)$/u.exec(name);
        if (parsed?.[1] === this.prefix) highest = Math.max(highest, Number(parsed[2]));
      }
      const id = `${this.prefix}-${highest + 1}`;
      const now = this.store.now();
      const task: Task = {
        id,
        title,
        status,
        description: input.description ?? "",
        labels,
        ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
        createdAt: now,
        updatedAt: now,
        version: 1,
      };
      const receipt = await this.store.save(
        [{ path: cardPath(id), text: toDocument(task) }],
        `Task ${id}: create`,
      );
      return { ...receipt, task };
    });
  }

  async get(taskId: string): Promise<Task> {
    return this.card(normalizeTaskId(taskId));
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
    return this.store.transaction(async () => {
      const current = await this.card(id);
      if (options.expectedVersion !== undefined && options.expectedVersion !== current.version) {
        throw new AgentDataError(
          "AGENT_DATA_CONFLICT",
          `Task ${id} is at version ${current.version}, not ${options.expectedVersion}.`,
        );
      }
      const changed: string[] = [];
      const next = {
        title: changes.title ?? current.title,
        status: changes.status ?? current.status,
        description: changes.description ?? current.description,
        labels: labels ?? current.labels,
        assignee:
          changes.assignee === undefined ? current.assignee : (changes.assignee ?? undefined),
      };
      if (next.title !== current.title) changed.push("title");
      if (next.status !== current.status) changed.push("status");
      if (next.description !== current.description) changed.push("description");
      if (next.labels.join("\n") !== current.labels.join("\n")) changed.push("labels");
      if (next.assignee !== current.assignee) changed.push("assignee");
      if (changed.length === 0) return { task: current };
      const task: Task = {
        id: current.id,
        title: next.title,
        status: next.status,
        description: next.description,
        labels: next.labels,
        ...(next.assignee === undefined ? {} : { assignee: next.assignee }),
        createdAt: current.createdAt,
        updatedAt: this.store.now(),
        version: current.version + 1,
      };
      const receipt = await this.store.save(
        [{ path: cardPath(id), text: toDocument(task) }],
        `Task ${id}: update ${changed.join(", ")}`,
      );
      return { ...receipt, task };
    });
  }

  private async all(): Promise<Task[]> {
    const tasks: Task[] = [];
    for (const name of await this.store.names(TASKS_FOLDER)) {
      const text = await this.store.read(cardPath(name));
      if (text !== undefined) tasks.push(parseCard(text, cardPath(name)));
    }
    return tasks.sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) ||
        parseTaskId(b.id).number - parseTaskId(a.id).number,
    );
  }

  async list(filter: TaskFilter = {}): Promise<TaskPage> {
    const limit = Math.min(Math.max(Math.trunc(filter.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
    const offset = filter.cursor === undefined ? 0 : Number(filter.cursor);
    if (!Number.isInteger(offset) || offset < 0)
      throw invalid("The cursor is not from a task page.");
    const found = (await this.all()).filter((task) => matches(task, filter));
    const tasks = found.slice(offset, offset + limit);
    const more = offset + limit < found.length;
    return { tasks, ...(more ? { nextCursor: String(offset + limit) } : {}) };
  }

  async search(query: string, options: { readonly limit?: number } = {}): Promise<readonly Task[]> {
    return (await this.list({ query, limit: options.limit ?? 20 })).tasks;
  }

  async comments(taskId: string): Promise<readonly TaskComment[]> {
    const id = normalizeTaskId(taskId);
    await this.card(id);
    const comments: TaskComment[] = [];
    for (const name of await this.store.names(commentsFolder(id))) {
      const file = `${commentsFolder(id)}/${name}`;
      const text = await this.store.read(file);
      if (text === undefined || !name.endsWith(".md")) continue;
      const { data, body } = parseMarkdown(text, file);
      comments.push({
        id: String(integerField(data, "id", file)),
        author: stringField(data, "author", file),
        body,
        createdAt: stringField(data, "created_at", file),
      });
    }
    return comments.sort((a, b) => Number(a.id) - Number(b.id));
  }

  async addComment(
    taskId: string,
    input: { readonly body: string; readonly author: string },
  ): Promise<Receipt & { comment: TaskComment }> {
    const id = normalizeTaskId(taskId);
    checkOneLine("The author", input.author, 100);
    if (typeof input.body !== "string" || !input.body.trim())
      throw invalid("A comment needs text.");
    return this.store.transaction(async () => {
      await this.card(id);
      let highest = 0;
      for (const name of await this.store.names(commentsFolder(id))) {
        const parsed = /^(\d+)\.md$/u.exec(name);
        if (parsed?.[1]) highest = Math.max(highest, Number(parsed[1]));
      }
      const number = highest + 1;
      const comment: TaskComment = {
        id: String(number),
        author: input.author,
        body: input.body,
        createdAt: this.store.now(),
      };
      const text = formatDocument(
        { id: number, author: comment.author, created_at: comment.createdAt },
        comment.body,
      );
      const receipt = await this.store.save(
        [{ path: commentPath(id, number), text }],
        `Task ${id}: comment ${number}`,
      );
      return { ...receipt, comment };
    });
  }
}
