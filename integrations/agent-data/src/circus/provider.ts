import { createHash } from "node:crypto";
import { AgentDataError } from "#agent-data/errors.ts";
import { checkSectionName, invalid } from "#agent-data/identifiers.ts";
import type {
  MilestoneProvider,
  Section,
  StateProvider,
  StatusType,
  Task,
  TaskProvider,
} from "#agent-data/providers.ts";
import {
  CIRCUS_TEXTS,
  type CircusTask,
  type CircusTasks,
  type CircusText,
  type FullCircusTask,
} from "./client.ts";

const STATUSES: Readonly<Record<CircusTask["status"], readonly [name: string, type: StatusType]>> =
  {
    backlog: ["Backlog", "backlog"],
    next: ["Next", "unstarted"],
    working: ["In Progress", "started"],
    done: ["Done", "completed"],
    canceled: ["Canceled", "canceled"],
  };
/** Circus knows itself which chats work on a task. */
const AGENTS = "agents";
const VERSION_DIGITS = 12;

/**
 * Circus has one version for all texts of a task, so a save of Findings would make a State that the
 * session read look old. The version of a section is therefore a hash of its text.
 */
function versionOf(text: string): number {
  return text
    ? parseInt(createHash("sha256").update(text).digest("hex").slice(0, VERSION_DIGITS), 16)
    : 0;
}

const isText = (name: string): name is CircusText =>
  (CIRCUS_TEXTS as readonly string[]).includes(name);

function sectionOf(task: FullCircusTask, name: CircusText): Section {
  const body = task[name];
  const written = { updatedAt: task.changed, updatedBy: "Circus" };
  return { name, body, version: versionOf(body), length: body.length, ...written };
}

export function createCircusState(circus: CircusTasks): StateProvider {
  const read = async (taskId: string, name: string): Promise<Section | undefined> => {
    checkSectionName(name);
    if (!isText(name)) return undefined;
    const section = sectionOf(await circus.show(taskId), name);
    return section.body ? section : undefined;
  };
  return {
    async listSections(taskId) {
      const task = await circus.show(taskId);
      return CIRCUS_TEXTS.filter((name) => task[name])
        .toSorted()
        .map((name) => {
          const { body: _, ...meta } = sectionOf(task, name);
          return meta;
        });
    },
    readSection: read,
    async writeSection(taskId, name, body, { expectedVersion }) {
      checkSectionName(name);
      if (name === AGENTS) return { status: "unchanged", version: 0 };
      if (!isText(name)) throw invalid(`A task of Circus has only: ${CIRCUS_TEXTS.join(", ")}.`);
      const task = await circus.show(taskId);
      const conflict = () =>
        new AgentDataError("AGENT_DATA_CONFLICT", `${name} of ${task.number} changed.`);
      if (versionOf(task[name]) !== expectedVersion) throw conflict();
      const text = body.trim();
      if (text === task[name]) return { status: "unchanged", version: expectedVersion };
      const change = [
        "tasks",
        "edit",
        task.number,
        `--${name}=${text}`,
        "--version",
        String(task.version),
      ];
      try {
        await circus.ask(change);
      } catch (error) {
        // Another agent saved a text between the read and this save.
        if ((await circus.show(taskId)).version !== task.version) throw conflict();
        throw error;
      }
      return { status: "ok", version: versionOf(text) };
    },
    history: () => Promise.resolve([]),
    async readVersion(taskId, name, version) {
      const section = await read(taskId, name);
      if (section?.version === version) return section;
      throw new AgentDataError(
        "AGENT_DATA_VERSION_NOT_FOUND",
        "Circus keeps only the last version.",
      );
    },
  };
}

/** The log of a task has its milestones and its comments. */
export function createCircusMilestones(circus: CircusTasks): MilestoneProvider {
  const list = async (taskId: string) =>
    (await circus.show(taskId)).log.map(({ time, by, text }, index) => ({
      id: index + 1,
      body: text,
      author: by,
      createdAt: time,
    }));
  return {
    async append(taskId, { body }) {
      await circus.ask(["tasks", "note", taskId, "--", body]);
      const milestone = (await list(taskId)).findLast((line) => line.body === body.trim());
      if (!milestone)
        throw new AgentDataError("AGENT_DATA_REQUEST_FAILED", "The line is not there.", "unknown");
      return { milestone };
    },
    async list(taskId, { limit } = {}) {
      const lines = await list(taskId);
      return limit === undefined ? lines : lines.slice(-limit);
    },
  };
}

function cardOf(task: CircusTask & Partial<FullCircusTask>): Task {
  const [status, statusType] = STATUSES[task.status];
  return {
    id: task.number,
    title: task.title,
    status,
    statusType,
    description: task.description ?? "",
    labels: task.labels ?? [],
    createdAt: task.created ?? task.changed,
    updatedAt: task.changed,
    version: Date.parse(task.changed),
    ...(task.linear?.url ? { url: task.linear.url } : {}),
  };
}

function statusOf(name: string): CircusTask["status"] {
  const wanted = name.trim().toLowerCase();
  const found = Object.entries(STATUSES).find(([key, [shown]]) =>
    [key, shown.toLowerCase()].includes(wanted),
  );
  if (found) return found[0] as CircusTask["status"];
  if (wanted === "todo") return "next";
  throw invalid(
    `Not a status of Circus: ${name}. Use one of: ${Object.values(STATUSES)
      .map(([shown]) => shown)
      .join(", ")}.`,
  );
}

export function createCircusCards(circus: CircusTasks): TaskProvider {
  const get = async (taskId: string) => cardOf(await circus.show(taskId));
  const setStatus = async (number: string, name: string) => {
    const status = statusOf(name);
    if (status === "working") await circus.ask(["tasks", "take", number]);
    else if (status === "done") await circus.ask(["tasks", "done", number]);
    else if (status === "canceled")
      throw invalid("Take the task and run `circus tasks cancel REASON`.");
    else await circus.ask(["tasks", "edit", number, "--status", status]);
  };
  const find = async (args: readonly string[]) => {
    const found = await circus.ask<{ tasks: CircusTask[] }>(["tasks", ...args], "not-applied");
    return found.tasks.map(cardOf);
  };
  return {
    get,
    async create({ title, description, status, labels = [], assignee }) {
      if (assignee) throw invalid("A task of Circus has no assignee.");
      const wanted = status === undefined ? undefined : statusOf(status);
      if (wanted === "done" || wanted === "canceled") throw invalid("A new task is open.");
      const fields = [
        ...circus.project,
        ...(description ? [`--description=${description}`] : []),
        ...labels.map((label) => `--label=${label}`),
        ...(wanted === "working" ? ["--take"] : []),
      ];
      const made = await circus.ask<{ number: string }>(["tasks", "new", ...fields, "--", title]);
      if (wanted === "backlog") await setStatus(made.number, "backlog");
      return { task: await get(made.number) };
    },
    async update(taskId, changes, { expectedVersion } = {}) {
      if (changes.assignee) throw invalid("A task of Circus has no assignee.");
      const task = await circus.show(taskId);
      const card = cardOf(task);
      if (expectedVersion !== undefined && card.version !== expectedVersion)
        throw new AgentDataError("AGENT_DATA_CONFLICT", `${task.number} changed.`);
      const { title, description, labels, status } = changes;
      const has = (all: readonly string[], label: string) =>
        all.some((other) => other.toLowerCase() === label.toLowerCase());
      const fields = [
        ...(title !== undefined && title !== task.title ? [`--title=${title}`] : []),
        ...(description !== undefined && description.trim() !== task.description
          ? [`--description=${description}`, "--version", String(task.version)]
          : []),
        ...(labels ?? [])
          .filter((label) => !has(card.labels, label))
          .map((label) => `--label=${label}`),
        ...(labels ? card.labels.filter((label) => !has(labels, label)) : []).map(
          (label) => `--unlabel=${label}`,
        ),
      ];
      if (fields.length) await circus.ask(["tasks", "edit", task.number, ...fields]);
      if (status !== undefined && statusOf(status) !== task.status)
        await setStatus(task.number, status);
      return { task: await get(taskId) };
    },
    async list({ status, label, query, limit, assignee } = {}) {
      if (assignee) return { tasks: [] };
      const fields = [
        ...circus.project,
        ...(status ? ["--status", statusOf(status)] : []),
        ...(label ? [`--label=${label}`] : []),
        ...(limit === undefined ? [] : ["--limit", String(limit)]),
      ];
      return { tasks: await find(query ? ["search", ...fields, "--", query] : ["ls", ...fields]) };
    },
    search: (query, { limit } = {}) =>
      find([
        "search",
        ...circus.project,
        ...(limit === undefined ? [] : ["--limit", String(limit)]),
        "--",
        query,
      ]),
    comments: () => Promise.resolve([]),
    async addComment(taskId, { body, author }) {
      await circus.ask(["tasks", "note", taskId, "--", body]);
      return { comment: { id: "log", author, body, createdAt: new Date().toISOString() } };
    },
  };
}
