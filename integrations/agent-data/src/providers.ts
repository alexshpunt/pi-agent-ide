/**
 * Provider interfaces of the agent data domains. A provider stores one or more domains in one
 * place (a Markdown folder, Linear, Supabase). The domain layers above them (the `task://` and
 * `memory://` resources) never touch storage directly, so a per-project config can move each
 * domain to another provider.
 *
 * Contract shared by every provider:
 * - Failures are `AgentDataError`s with the stable codes of `errors.ts`.
 * - A mutating call that returns has saved its change; a failed call that reports the effect
 *   `not-applied` has changed nothing.
 * - A mutating call returns the `commit` it made when the provider keeps a Git history.
 * - Timestamps are ISO 8601 strings in UTC.
 * - `taskId` is a task identifier such as `AGENT-12`, in any letter case; results use upper case.
 */

import type { RecordRules } from "#agent-data/memory/record.ts";

export const DOMAINS = ["tasks", "state", "milestones", "memory"] as const;
export type Domain = (typeof DOMAINS)[number];

/** What a mutating call returns besides its value. */
export interface Receipt {
  /** The short hash of the Git commit that holds the change, when the provider commits. */
  readonly commit?: string;
  /** Set when a change was saved only in part: what was left out, in words for the agent. */
  readonly incomplete?: string;
}

// ---------------------------------------------------------------- tasks

/**
 * The workflow categories of Linear as its issues report them. `completed`, `canceled` and
 * `duplicate` (Linear's own category of the Duplicate state) end a task; the others are open.
 */
export const STATUS_TYPES = [
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
  "duplicate",
] as const;
export type StatusType = (typeof STATUS_TYPES)[number];

/** Whether a status category ends the task. */
export function isClosedType(type: StatusType): boolean {
  return type === "completed" || type === "canceled" || type === "duplicate";
}

export interface Task {
  readonly id: string;
  readonly title: string;
  /** A provider-defined status name, such as `Backlog`, `In Progress` or `Done`. */
  readonly status: string;
  /**
   * The category of the status, when the provider knows it: a status is a name that a team
   * chooses (`Shipped`, `Duplicate`), while its category tells whether the task is closed. Absent
   * when the provider keeps no categories, as the local one; then only the name is known.
   */
  readonly statusType?: StatusType;
  /** Markdown; empty when the task has none. */
  readonly description: string;
  readonly labels: readonly string[];
  readonly assignee?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /**
   * Grows with every change of the card; compare it for equality only. A local provider counts
   * 1, 2, 3; a service without versions may derive it from its update time.
   */
  readonly version: number;
  /** A link to the task in its service, when it has one. */
  readonly url?: string;
}

export interface NewTask {
  readonly title: string;
  readonly description?: string;
  /** The provider's default status when omitted. */
  readonly status?: string;
  readonly labels?: readonly string[];
  readonly assignee?: string;
}

/** Fields to change; an omitted field stays as it is and a null `assignee` clears it. */
export interface TaskUpdate {
  readonly title?: string;
  readonly description?: string;
  readonly status?: string;
  readonly labels?: readonly string[];
  readonly assignee?: string | null;
}

export interface TaskFilter {
  readonly status?: string;
  readonly label?: string;
  readonly assignee?: string;
  /**
   * Every word must appear in the title, identifier, description or labels. A provider backed by
   * a service may rank by relevance instead (Linear does), so it can return looser matches.
   */
  readonly query?: string;
  /** At most this many tasks; 50 when omitted. */
  readonly limit?: number;
  /** The `nextCursor` of the previous page. */
  readonly cursor?: string;
}

/** Tasks newest first. */
export interface TaskPage {
  readonly tasks: readonly Task[];
  readonly nextCursor?: string;
}

export interface TaskComment {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface TaskProvider {
  /** Create a task; the provider assigns its identifier. */
  create(input: NewTask): Promise<Receipt & { readonly task: Task }>;
  /** Fails with AGENT_DATA_TASK_NOT_FOUND. */
  get(taskId: string): Promise<Task>;
  /**
   * Change fields. With `expectedVersion` the change applies only to that version of the card;
   * a stale version fails with AGENT_DATA_CONFLICT. A change that alters nothing keeps the
   * version and makes no commit.
   */
  update(
    taskId: string,
    changes: TaskUpdate,
    options?: { readonly expectedVersion?: number },
  ): Promise<Receipt & { readonly task: Task }>;
  list(filter?: TaskFilter): Promise<TaskPage>;
  /** The first matches of a text query, newest first. */
  search(query: string, options?: { readonly limit?: number }): Promise<readonly Task[]>;
  /** Oldest first. Fails with AGENT_DATA_TASK_NOT_FOUND. */
  comments(taskId: string): Promise<readonly TaskComment[]>;
  addComment(
    taskId: string,
    input: { readonly body: string; readonly author: string },
  ): Promise<Receipt & { readonly comment: TaskComment }>;
}

// ---------------------------------------------------------------- state sections

export interface SectionMeta {
  readonly name: string;
  readonly version: number;
  readonly updatedAt: string;
  readonly updatedBy: string;
  /** The body length in characters. */
  readonly length: number;
  /**
   * The version last mirrored to an outside service, or null when it never was. Absent when the
   * provider does not mirror.
   */
  readonly mirroredVersion?: number | null;
}

export interface Section extends SectionMeta {
  /** Markdown without a heading. */
  readonly body: string;
}

export interface RevisionMeta {
  readonly version: number;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly length: number;
}

export interface SectionWrite {
  /** `unchanged` when the body equals the current one; the version stays. */
  readonly status: "ok" | "unchanged";
  readonly version: number;
}

/** Where a provider last mirrored a task's state to an outside service, such as Linear comments. */
export interface MirrorStatus {
  /** A link to the task in the outside service. */
  readonly url?: string;
  readonly lastSyncAt?: string | null;
  readonly lastSyncError?: string | null;
}

/** What one mirror run did. `errors` lists failures; the pending changes stay queued. */
export interface MirrorReport {
  readonly commentsCreated: number;
  readonly commentsUpdated: number;
  readonly milestoneBatches: number;
  readonly attachments: number;
  readonly errors: readonly string[];
}

/** One-way mirroring of a task's sections and milestones to an outside service. */
export interface Mirror {
  /** Undefined when the provider knows nothing about the task yet. */
  status(taskId: string): Promise<MirrorStatus | undefined>;
  /** Mirror the pending changes now. Fails with AGENT_DATA_SYNC_BUSY while another run is going. */
  sync(taskId: string): Promise<MirrorReport>;
}

/**
 * Named Markdown sections of a task with compare-and-swap saves and full version history.
 * A task need not exist as a card to hold sections.
 */
export interface StateProvider {
  /** Present when the provider mirrors sections and milestones to an outside service. */
  readonly mirror?: Mirror;
  /** The task's sections ordered by name; empty when it has none. */
  listSections(taskId: string): Promise<readonly SectionMeta[]>;
  /** Undefined when the section does not exist. */
  readSection(taskId: string, name: string): Promise<Section | undefined>;
  /**
   * Save `body` as the next version. `expectedVersion` is the version the caller based the body
   * on, or 0 to create the section; any other current version fails with AGENT_DATA_CONFLICT
   * and changes nothing.
   */
  writeSection(
    taskId: string,
    name: string,
    body: string,
    options: { readonly expectedVersion: number; readonly author: string },
  ): Promise<Receipt & SectionWrite>;
  /** Versions newest first; empty for a missing section. `limit` is 100 when omitted. */
  history(
    taskId: string,
    name: string,
    options?: { readonly limit?: number },
  ): Promise<readonly RevisionMeta[]>;
  /** Any saved version, read-only. Fails with AGENT_DATA_VERSION_NOT_FOUND. */
  readVersion(taskId: string, name: string, version: number): Promise<Section>;
}

// ---------------------------------------------------------------- milestones

export interface Milestone {
  /**
   * Unique and growing with each milestone of the task. A local provider counts 1, 2, 3 per
   * task; a service may number across tasks, so compare ids only for order.
   */
  readonly id: number;
  readonly body: string;
  readonly author: string;
  readonly createdAt: string;
  /** Whether the milestone was mirrored to an outside service; absent when the provider does not mirror. */
  readonly mirrored?: boolean;
}

/** An append-only log per task. */
export interface MilestoneProvider {
  append(
    taskId: string,
    input: { readonly body: string; readonly author: string },
  ): Promise<Receipt & { readonly milestone: Milestone }>;
  /** The latest `limit` milestones (all when omitted), oldest first. */
  list(taskId: string, options?: { readonly limit?: number }): Promise<readonly Milestone[]>;
}

// ---------------------------------------------------------------- memory

/**
 * A memory record. Records live at the store root or in a catalog; the record named
 * `_catalog` of a catalog describes it. Names are lower case letters, digits and hyphens.
 */
export interface MemoryRef {
  readonly catalog?: string;
  readonly name: string;
}

export interface MemoryRecord {
  readonly ref: MemoryRef;
  /** The whole file: front matter and body. */
  readonly text: string;
  /** A hash of `text`. */
  readonly version: string;
}

export interface MemoryWrite {
  readonly status: "created" | "updated" | "unchanged";
  readonly version: string;
}

/**
 * Memory records and catalogs. The provider stores text and enforces placement only: the record
 * rules (front matter, kinds, summaries) belong to the memory domain above it.
 */
export interface MemoryProvider {
  /** Of a store whose records have another form than those of the local store. */
  readonly rules?: RecordRules;
  /** Names of the catalogs that have a description, sorted. */
  listCatalogs(): Promise<readonly string[]>;
  /** Records of a catalog, or of the store root, sorted by name; descriptions are not listed. */
  listRecords(catalog?: string): Promise<readonly MemoryRef[]>;
  /** Fails with AGENT_DATA_RECORD_NOT_FOUND. */
  read(ref: MemoryRef): Promise<MemoryRecord>;
  /**
   * Save a record. `expectedVersion` is the version the caller based the text on, or null to
   * create; a different current state fails with AGENT_DATA_CONFLICT. A record in a catalog
   * needs the catalog's description first (AGENT_DATA_PARENT_MISSING); a catalog and a root
   * record cannot share a name (AGENT_DATA_ALREADY_EXISTS).
   */
  write(
    ref: MemoryRef,
    text: string,
    options: { readonly expectedVersion: string | null },
  ): Promise<Receipt & MemoryWrite>;
  /**
   * Delete a record. A catalog's description can be deleted only when the catalog has no
   * records (AGENT_DATA_NOT_EMPTY).
   */
  remove(ref: MemoryRef, options?: { readonly expectedVersion?: string }): Promise<Receipt>;
  /** Rename a record or move it to another catalog; a catalog description cannot move. */
  move(from: MemoryRef, to: MemoryRef): Promise<Receipt>;
}

/** The providers configured for a project; a domain handled elsewhere is absent. */
export interface AgentDataProviders {
  readonly tasks?: TaskProvider;
  readonly state?: StateProvider;
  readonly milestones?: MilestoneProvider;
  readonly memory?: MemoryProvider;
}
