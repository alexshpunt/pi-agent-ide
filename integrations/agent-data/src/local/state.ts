import { AgentDataError } from "#agent-data/errors.ts";
import {
  checkOneLine,
  checkSectionName,
  invalid,
  normalizeTaskId,
} from "#agent-data/identifiers.ts";
import type {
  Milestone,
  MilestoneProvider,
  Receipt,
  RevisionMeta,
  Section,
  SectionMeta,
  SectionWrite,
  StateProvider,
} from "#agent-data/providers.ts";
import {
  formatDocument,
  integerField,
  parseMarkdown,
  stringField,
} from "#agent-data/storage/documents.ts";
import { taskFolder } from "./tasks.ts";
import type { LocalStore } from "./store.ts";

const HISTORY_LIMIT = 100;

const stateFolder = (taskId: string): string => `${taskFolder(taskId)}/state`;
const sectionPath = (taskId: string, name: string): string => `${stateFolder(taskId)}/${name}.md`;
const historyFolder = (taskId: string, name: string): string =>
  `${stateFolder(taskId)}/${name}.history`;
const versionPath = (taskId: string, name: string, version: number): string =>
  `${historyFolder(taskId, name)}/${version}.md`;

function parseSection(name: string, text: string, file: string): Section {
  const { data, body } = parseMarkdown(text, file);
  return {
    name,
    body,
    version: integerField(data, "version", file),
    updatedAt: stringField(data, "updated_at", file),
    updatedBy: stringField(data, "updated_by", file),
    length: body.length,
  };
}

/**
 * Task state as Markdown files: `tasks/<ID>/state/<section>.md` holds the current version and
 * `tasks/<ID>/state/<section>.history/<n>.md` every earlier one, so history works without Git.
 */
export class LocalStateProvider implements StateProvider {
  private readonly store: LocalStore;

  constructor(store: LocalStore) {
    this.store = store;
  }

  async readSection(taskId: string, name: string): Promise<Section | undefined> {
    const id = normalizeTaskId(taskId);
    checkSectionName(name);
    const file = sectionPath(id, name);
    const text = await this.store.read(file);
    return text === undefined ? undefined : parseSection(name, text, file);
  }

  async listSections(taskId: string): Promise<readonly SectionMeta[]> {
    const id = normalizeTaskId(taskId);
    const sections: SectionMeta[] = [];
    for (const file of await this.store.names(stateFolder(id))) {
      if (!file.endsWith(".md")) continue;
      const section = await this.readSection(id, file.slice(0, -3));
      if (section) {
        const { body: _body, ...meta } = section;
        sections.push(meta);
      }
    }
    return sections;
  }

  async writeSection(
    taskId: string,
    name: string,
    body: string,
    options: { readonly expectedVersion: number; readonly author: string },
  ): Promise<Receipt & SectionWrite> {
    const id = normalizeTaskId(taskId);
    checkSectionName(name);
    checkOneLine("The author", options.author, 100);
    if (typeof body !== "string") throw invalid("A section body is text.");
    if (!Number.isInteger(options.expectedVersion) || options.expectedVersion < 0) {
      throw invalid("The expected version is 0 or a saved version number.");
    }
    return this.store.transaction(async () => {
      const file = sectionPath(id, name);
      const currentText = await this.store.read(file);
      const current = currentText === undefined ? undefined : parseSection(name, currentText, file);
      const currentVersion = current?.version ?? 0;
      if (options.expectedVersion !== currentVersion) {
        throw new AgentDataError(
          "AGENT_DATA_CONFLICT",
          `${id}/${name} is at version ${currentVersion}, not ${options.expectedVersion}.`,
        );
      }
      if (current && current.body === body) return { status: "unchanged", version: currentVersion };
      const version = currentVersion + 1;
      const text = formatDocument(
        { version, updated_at: this.store.now(), updated_by: options.author },
        body,
      );
      const changes = [{ path: file, text }];
      if (currentText !== undefined)
        changes.push({ path: versionPath(id, name, currentVersion), text: currentText });
      const receipt = await this.store.save(changes, `State ${id}/${name}: version ${version}`);
      return { ...receipt, status: "ok", version };
    });
  }

  async history(
    taskId: string,
    name: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly RevisionMeta[]> {
    const current = await this.readSection(taskId, name);
    if (!current) return [];
    const limit = Math.max(Math.trunc(options.limit ?? HISTORY_LIMIT), 1);
    const revisions: RevisionMeta[] = [];
    for (let version = current.version; version >= 1 && revisions.length < limit; version--) {
      const revision = await this.readVersion(taskId, name, version).catch((error: unknown) => {
        if (error instanceof AgentDataError && error.code === "AGENT_DATA_VERSION_NOT_FOUND")
          return undefined;
        throw error;
      });
      if (revision) {
        revisions.push({
          version,
          updatedAt: revision.updatedAt,
          updatedBy: revision.updatedBy,
          length: revision.length,
        });
      }
    }
    return revisions;
  }

  async readVersion(taskId: string, name: string, version: number): Promise<Section> {
    const id = normalizeTaskId(taskId);
    checkSectionName(name);
    const notFound = new AgentDataError(
      "AGENT_DATA_VERSION_NOT_FOUND",
      `${id}/${name} has no version ${version}.`,
    );
    if (!Number.isInteger(version) || version < 1) throw notFound;
    const current = await this.readSection(id, name);
    if (current?.version === version) return current;
    const file = versionPath(id, name, version);
    const text = await this.store.read(file);
    if (text === undefined) throw notFound;
    return parseSection(name, text, file);
  }
}

const milestonesFolder = (taskId: string): string => `${taskFolder(taskId)}/milestones`;
const milestonePath = (taskId: string, id: number): string =>
  `${milestonesFolder(taskId)}/${String(id).padStart(6, "0")}.md`;

/** Milestones as one file each: `tasks/<ID>/milestones/<n>.md`. */
export class LocalMilestoneProvider implements MilestoneProvider {
  private readonly store: LocalStore;

  constructor(store: LocalStore) {
    this.store = store;
  }

  async append(
    taskId: string,
    input: { readonly body: string; readonly author: string },
  ): Promise<Receipt & { milestone: Milestone }> {
    const task = normalizeTaskId(taskId);
    checkOneLine("The author", input.author, 100);
    if (typeof input.body !== "string" || !input.body.trim())
      throw invalid("A milestone needs text.");
    return this.store.transaction(async () => {
      let highest = 0;
      for (const name of await this.store.names(milestonesFolder(task))) {
        const parsed = /^(\d+)\.md$/u.exec(name);
        if (parsed?.[1]) highest = Math.max(highest, Number(parsed[1]));
      }
      const id = highest + 1;
      const milestone: Milestone = {
        id,
        body: input.body,
        author: input.author,
        createdAt: this.store.now(),
      };
      const text = formatDocument(
        { id, author: milestone.author, created_at: milestone.createdAt },
        milestone.body,
      );
      const receipt = await this.store.save(
        [{ path: milestonePath(task, id), text }],
        `Milestone ${task}: ${id}`,
      );
      return { ...receipt, milestone };
    });
  }

  async list(
    taskId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly Milestone[]> {
    const task = normalizeTaskId(taskId);
    const names = (await this.store.names(milestonesFolder(task)))
      .filter((name) => /^\d+\.md$/u.test(name))
      .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10));
    const wanted =
      options.limit === undefined ? names : names.slice(-Math.max(Math.trunc(options.limit), 1));
    const milestones: Milestone[] = [];
    for (const name of wanted) {
      const file = `${milestonesFolder(task)}/${name}`;
      const text = await this.store.read(file);
      if (text === undefined) continue;
      const { data, body } = parseMarkdown(text, file);
      milestones.push({
        id: integerField(data, "id", file),
        body,
        author: stringField(data, "author", file),
        createdAt: stringField(data, "created_at", file),
      });
    }
    return milestones;
  }
}
