import { AgentDataError } from "#agent-data/errors.ts";
import { checkSectionName, invalid, normalizeTaskId } from "#agent-data/identifiers.ts";
import type {
  Milestone,
  MilestoneProvider,
  Mirror,
  MirrorReport,
  MirrorStatus,
  Receipt,
  RevisionMeta,
  Section,
  SectionMeta,
  SectionWrite,
  StateProvider,
} from "#agent-data/providers.ts";
import {
  type IssueRow,
  type MilestoneRow,
  type SectionMetaRow,
  type SectionRow,
  SupabaseTaskMemory,
  type TaskMemoryBackend,
  UnknownIssue,
} from "./client.ts";
import { loadSupabaseConfig, type SupabaseConfig } from "./config.ts";

const HISTORY_LIMIT = 100;
/** The most milestones the database returns in one call. */
const MILESTONE_LIMIT = 500;

/** Task identities of one process: the registered issue rows, looked up lazily. */
class Issues {
  private readonly backend: TaskMemoryBackend;
  private readonly rows = new Map<string, IssueRow>();

  constructor(backend: TaskMemoryBackend) {
    this.backend = backend;
  }

  async lookup(identifier: string): Promise<IssueRow | undefined> {
    const cached = this.rows.get(identifier);
    if (cached) return cached;
    const found = await this.backend.findIssue(identifier);
    if (found) this.rows.set(identifier, found);
    return found ?? undefined;
  }

  /** The registered issue, registering it through the Edge Function when Supabase has no row. */
  private async ensure(identifier: string): Promise<IssueRow> {
    const found = await this.lookup(identifier);
    if (found) return found;
    const resolved = await this.backend.resolveIssue(identifier);
    this.rows.set(identifier, resolved);
    return resolved;
  }

  /** Run a write against the registered issue; re-resolve once when the cached row is gone. */
  async with<T>(identifier: string, run: (issue: IssueRow) => Promise<T>): Promise<T> {
    const issue = await this.ensure(identifier);
    try {
      return await run(issue);
    } catch (error) {
      if (!(error instanceof UnknownIssue)) throw error;
      this.rows.delete(identifier);
      return run(await this.ensure(identifier));
    }
  }

  /** A read against the registered issue; an unknown row reads as no issue. */
  async read<T>(identifier: string, run: (issue: IssueRow) => Promise<T>, missing: T): Promise<T> {
    const issue = await this.lookup(identifier);
    if (!issue) return missing;
    try {
      return await run(issue);
    } catch (error) {
      if (!(error instanceof UnknownIssue)) throw error;
      this.rows.delete(identifier);
      return missing;
    }
  }
}

function sectionMeta(row: SectionMetaRow): SectionMeta {
  return {
    name: row.section,
    version: row.version,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    length: row.length,
    mirroredVersion: row.synced_version,
  };
}

function section(row: SectionRow): Section {
  return {
    name: row.section,
    body: row.body,
    version: row.version,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by,
    length: row.body.length,
    mirroredVersion: row.synced_version,
  };
}

function milestone(row: MilestoneRow): Milestone {
  return {
    id: row.milestone_id,
    body: row.body,
    author: row.created_by,
    createdAt: row.created_at,
    mirrored: row.synced_at !== null,
  };
}

class SupabaseMirror implements Mirror {
  private readonly backend: TaskMemoryBackend;
  private readonly issues: Issues;

  constructor(backend: TaskMemoryBackend, issues: Issues) {
    this.backend = backend;
    this.issues = issues;
  }

  async status(taskId: string): Promise<MirrorStatus | undefined> {
    const issue = await this.issues.lookup(normalizeTaskId(taskId));
    if (!issue) return undefined;
    return {
      ...(issue.url ? { url: issue.url } : {}),
      lastSyncAt: issue.last_sync_at,
      lastSyncError: issue.last_sync_error,
    };
  }

  async sync(taskId: string): Promise<MirrorReport> {
    const id = normalizeTaskId(taskId);
    const report = await this.issues.with(id, (issue) => this.backend.sync(issue.issue_id));
    return {
      commentsCreated: report.comments_created,
      commentsUpdated: report.comments_updated,
      milestoneBatches: report.batches,
      attachments: report.attachments,
      errors: report.errors.map((error) => error.error),
    };
  }
}

/** Task state in the Supabase `task_memory` schema, mirrored to Linear comments by an Edge Function. */
export class SupabaseStateProvider implements StateProvider {
  readonly mirror: Mirror;
  private readonly backend: TaskMemoryBackend;
  private readonly issues: Issues;

  constructor(backend: TaskMemoryBackend, issues: Issues) {
    this.backend = backend;
    this.issues = issues;
    this.mirror = new SupabaseMirror(backend, issues);
  }

  async listSections(taskId: string): Promise<readonly SectionMeta[]> {
    const id = normalizeTaskId(taskId);
    const rows = await this.issues.read(
      id,
      (issue) => this.backend.sections(issue.issue_id),
      [] as readonly SectionMetaRow[],
    );
    return rows.map(sectionMeta).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async readSection(taskId: string, name: string): Promise<Section | undefined> {
    const id = normalizeTaskId(taskId);
    checkSectionName(name);
    const row = await this.issues.read(
      id,
      (issue) => this.backend.section(issue.issue_id, name),
      null,
    );
    return row ? section(row) : undefined;
  }

  async writeSection(
    taskId: string,
    name: string,
    body: string,
    options: { readonly expectedVersion: number; readonly author: string },
  ): Promise<Receipt & SectionWrite> {
    const id = normalizeTaskId(taskId);
    checkSectionName(name);
    if (typeof body !== "string") throw invalid("A section body is text.");
    if (!Number.isInteger(options.expectedVersion) || options.expectedVersion < 0)
      throw invalid("The expected version is 0 or a saved version number.");
    const outcome = await this.issues.with(id, (issue) =>
      this.backend.writeSection(
        issue.issue_id,
        name,
        body,
        options.expectedVersion,
        options.author,
      ),
    );
    if (outcome.status === "conflict")
      throw new AgentDataError(
        "AGENT_DATA_CONFLICT",
        `${id}/${name} is at version ${outcome.version}, not ${options.expectedVersion}.`,
      );
    return { status: outcome.status, version: outcome.version };
  }

  async history(
    taskId: string,
    name: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly RevisionMeta[]> {
    const id = normalizeTaskId(taskId);
    checkSectionName(name);
    const limit = Math.max(Math.trunc(options.limit ?? HISTORY_LIMIT), 1);
    const rows = await this.issues.read(
      id,
      (issue) => this.backend.revisions(issue.issue_id, name, limit),
      [],
    );
    return rows.map((row) => ({
      version: row.version,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      length: row.length,
    }));
  }

  async readVersion(taskId: string, name: string, version: number): Promise<Section> {
    const id = normalizeTaskId(taskId);
    checkSectionName(name);
    const row = await this.issues.read(
      id,
      (issue) => this.backend.revision(issue.issue_id, name, version),
      null,
    );
    if (!row)
      throw new AgentDataError(
        "AGENT_DATA_VERSION_NOT_FOUND",
        `${id}/${name} has no version ${version}.`,
      );
    return {
      name,
      body: row.body,
      version: row.version,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      length: row.body.length,
    };
  }
}

/** The milestone log in the Supabase `task_memory` schema. */
export class SupabaseMilestoneProvider implements MilestoneProvider {
  private readonly backend: TaskMemoryBackend;
  private readonly issues: Issues;

  constructor(backend: TaskMemoryBackend, issues: Issues) {
    this.backend = backend;
    this.issues = issues;
  }

  async append(
    taskId: string,
    input: { readonly body: string; readonly author: string },
  ): Promise<Receipt & { milestone: Milestone }> {
    const id = normalizeTaskId(taskId);
    if (typeof input.body !== "string" || !input.body.trim())
      throw invalid("A milestone needs text.");
    const added = await this.issues.with(id, (issue) =>
      this.backend.addMilestone(issue.issue_id, input.body, input.author),
    );
    return {
      milestone: {
        id: added.milestone_id,
        body: input.body,
        author: input.author,
        createdAt: added.created_at,
        mirrored: false,
      },
    };
  }

  async list(
    taskId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly Milestone[]> {
    const id = normalizeTaskId(taskId);
    const limit = Math.min(
      Math.max(Math.trunc(options.limit ?? MILESTONE_LIMIT), 1),
      MILESTONE_LIMIT,
    );
    const rows = await this.issues.read(
      id,
      (issue) => this.backend.milestones(issue.issue_id, limit),
      [] as readonly MilestoneRow[],
    );
    return rows.map(milestone);
  }
}

export interface SupabaseProviders {
  readonly state: SupabaseStateProvider;
  readonly milestones: SupabaseMilestoneProvider;
}

/** State and milestones on one Supabase connection. `config` is read on every request. */
export function createSupabaseProviders(
  options: {
    readonly config?: () => Promise<SupabaseConfig | undefined>;
    readonly backend?: TaskMemoryBackend;
    readonly fetch?: typeof fetch;
  } = {},
): SupabaseProviders {
  const backend =
    options.backend ??
    new SupabaseTaskMemory(options.config ?? (() => loadSupabaseConfig()), options.fetch);
  const issues = new Issues(backend);
  return {
    state: new SupabaseStateProvider(backend, issues),
    milestones: new SupabaseMilestoneProvider(backend, issues),
  };
}
