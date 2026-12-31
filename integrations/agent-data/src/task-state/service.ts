import { ResourceError } from "pi-agent-ide/api/resource";
import { AgentDataError, type AgentDataErrorCode } from "#agent-data/errors.ts";
import type {
  MilestoneProvider,
  MirrorReport,
  StateProvider,
  Task,
  TaskProvider,
} from "#agent-data/providers.ts";
import {
  issueSource,
  parseTaskAddress,
  type SectionAddress,
  sectionSource,
  type TaskAddress,
} from "./address.ts";
import { BOUND_MILESTONES, type BoundContext, type Part, STATE_LIMIT } from "./bound-context.ts";
import { readCardView } from "./card-view.ts";
import { TaskCards } from "./cards.ts";
import { formatHistory, formatMilestones, formatOverview } from "./format.ts";

export const MAX_SECTION_LENGTH = 200_000;
export const MAX_MILESTONE_LENGTH = 4000;
const OVERVIEW_MILESTONES = 5;
const MILESTONE_LOG_LIMIT = 200;
const HISTORY_LIMIT = 100;

/**
 * The providers that hold one project's task state. `key` tells two stores apart. `tasks` is
 * present when the project's config gives the tasks domain to this integration (`local` or
 * `linear`); with `default` the task cards stay with the Linear extension.
 */
export interface TaskStateStores {
  readonly key: string;
  readonly state: StateProvider;
  readonly milestones: MilestoneProvider;
  readonly tasks?: TaskProvider;
}

/** The stores of a task, or without one those of the project for new tasks and lists. */
export type StoresOf = (cwd: string, task?: string) => Promise<TaskStateStores>;

/** Where a call runs: the working directory selects the project's providers. */
export interface TaskStateCall {
  readonly cwd: string;
  readonly signal?: AbortSignal | undefined;
}

const PUBLIC_CODES: Partial<Record<AgentDataErrorCode, string>> = {
  AGENT_DATA_CONFLICT: "TASK_MEMORY_CONFLICT",
  AGENT_DATA_VERSION_NOT_FOUND: "TASK_MEMORY_VERSION_NOT_FOUND",
  AGENT_DATA_TASK_NOT_FOUND: "TASK_ISSUE_NOT_FOUND",
  AGENT_DATA_INVALID_ARGUMENT: "TASK_MEMORY_INVALID_ADDRESS",
  AGENT_DATA_NOT_CONFIGURED: "TASK_MEMORY_NOT_CONFIGURED",
  AGENT_DATA_UNAUTHORIZED: "TASK_MEMORY_UNAUTHORIZED",
  AGENT_DATA_UNAVAILABLE: "TASK_MEMORY_UNAVAILABLE",
  AGENT_DATA_REQUEST_FAILED: "TASK_MEMORY_REQUEST_FAILED",
  AGENT_DATA_SERVICE_FAILED: "TASK_MEMORY_FUNCTION_FAILED",
  AGENT_DATA_SYNC_BUSY: "TASK_SYNC_BUSY",
  AGENT_DATA_COMMIT_FAILED: "TASK_MEMORY_COMMIT_FAILED",
  AGENT_DATA_LOCK_TIMEOUT: "TASK_MEMORY_LOCK_TIMEOUT",
  AGENT_DATA_CORRUPT_FILE: "TASK_MEMORY_CORRUPT_FILE",
  AGENT_DATA_CONFIG_INVALID: "TASK_MEMORY_CONFIG_INVALID",
};

/** Convert any failure to a ResourceError whose code and source are safe to show. */
export function resourceFailure(error: unknown, source: string): unknown {
  if (error instanceof ResourceError) return error;
  if (error instanceof AgentDataError)
    return new ResourceError(
      PUBLIC_CODES[error.code] ?? "TASK_MEMORY_FAILED",
      source,
      error.effect,
    );
  if (error instanceof Error && error.name === "AbortError") return error;
  return new ResourceError("TASK_MEMORY_FAILED", source, "unknown");
}

/** The public code of a failure, for a message that must name it without throwing. */
export function failureCode(error: unknown, source: string): string {
  const code = (resourceFailure(error, source) as { code?: unknown }).code;
  return typeof code === "string" ? code : "TASK_MEMORY_FAILED";
}

function taskOf(source: string): string | undefined {
  const address = parseTaskAddress(source);
  return address && "identifier" in address ? address.identifier : undefined;
}

export interface SavedSection {
  readonly version: number;
  readonly status: "ok" | "unchanged";
}

/**
 * Task memory operations for one Pi process, on the providers of the project. It remembers, per
 * section, the version this session last read or wrote, so a whole-section write never replaces
 * text the session has not seen.
 */
export class TaskState {
  private readonly stores: StoresOf;
  private readonly author: () => string;
  private readonly observed = new Map<string, number>();
  private readonly listeners = new Set<(identifier: string) => void>();

  onSummaryChange(listener: (identifier: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(identifier: string): void {
    for (const listener of this.listeners) listener(identifier);
  }
  /** The task card operations on the same providers. */
  readonly cards: TaskCards;

  constructor(stores: StoresOf, author: () => string) {
    this.stores = stores;
    this.author = author;
    this.cards = new TaskCards(stores, author);
  }

  /** Forget what the previous session read. */
  resetSession(): void {
    this.observed.clear();
    this.cards.resetSession();
  }

  private async open(call: TaskStateCall, task?: string): Promise<TaskStateStores> {
    call.signal?.throwIfAborted();
    return this.stores(call.cwd, task);
  }

  private observedKey(stores: TaskStateStores, source: string): string {
    return `${stores.key}\u0000${source}`;
  }

  async observedVersion(call: TaskStateCall, source: string): Promise<number | undefined> {
    return this.observed.get(this.observedKey(await this.open(call, taskOf(source)), source));
  }

  async overview(call: TaskStateCall, identifier: string): Promise<string> {
    const { state, milestones, tasks } = await this.open(call, identifier);
    const [mirror, sections, latest, card] = await Promise.all([
      state.mirror?.status(identifier),
      state.listSections(identifier),
      milestones.list(identifier, { limit: OVERVIEW_MILESTONES }),
      readCardView(tasks, identifier),
    ]);
    return formatOverview(identifier, mirror, sections, latest, card);
  }

  /** Current body and version; a missing section reads as empty text at version 0. */
  async readSection(call: TaskStateCall, address: SectionAddress, options: { observe: boolean }) {
    const stores = await this.open(call, address.identifier);
    const section = await stores.state.readSection(address.identifier, address.section);
    const current = { body: section?.body ?? "", version: section?.version ?? 0 };
    if (options.observe)
      this.observed.set(this.observedKey(stores, address.source), current.version);
    return current;
  }

  private checkBody(address: SectionAddress, body: string): void {
    if (body.length > MAX_SECTION_LENGTH)
      throw new ResourceError("TASK_MEMORY_TOO_LARGE", address.source, "not-applied");
  }

  private async save(
    stores: TaskStateStores,
    address: SectionAddress,
    body: string,
    expected: number,
    observe = true,
  ): Promise<SavedSection | "conflict"> {
    try {
      const saved = await stores.state.writeSection(address.identifier, address.section, body, {
        expectedVersion: expected,
        author: this.author(),
      });
      if (observe) this.observed.set(this.observedKey(stores, address.source), saved.version);
      if (saved.status === "ok" && address.section === "state") this.changed(address.identifier);
      return { version: saved.version, status: saved.status };
    } catch (error) {
      if (error instanceof AgentDataError && error.code === "AGENT_DATA_CONFLICT")
        return "conflict";
      throw error;
    }
  }

  /** Save an edit computed on the text read at `baseVersion`. */
  async saveEdit(
    call: TaskStateCall,
    address: SectionAddress,
    body: string,
    baseVersion: number,
    options: { observe: boolean } = { observe: true },
  ): Promise<SavedSection> {
    this.checkBody(address, body);
    const saved = await this.save(
      await this.open(call, address.identifier),
      address,
      body,
      baseVersion,
      options.observe,
    );
    if (saved === "conflict")
      throw new ResourceError("TASK_MEMORY_CONFLICT", address.source, "not-applied");
    return saved;
  }

  /**
   * Replace a whole section. The expected version is the one this session last saw; a section
   * the session never read can only be created.
   */
  async writeWhole(
    call: TaskStateCall,
    address: SectionAddress,
    body: string,
  ): Promise<SavedSection> {
    this.checkBody(address, body);
    const stores = await this.open(call, address.identifier);
    const seen = this.observed.get(this.observedKey(stores, address.source));
    const saved = await this.save(stores, address, body, seen ?? 0);
    if (saved === "conflict")
      throw new ResourceError(
        seen === undefined ? "TASK_MEMORY_READ_FIRST" : "TASK_MEMORY_CONFLICT",
        address.source,
        "not-applied",
      );
    return saved;
  }

  async history(
    call: TaskStateCall,
    address: Extract<TaskAddress, { kind: "history" }>,
  ): Promise<string> {
    const { state } = await this.open(call, address.identifier);
    const revisions = await state.history(address.identifier, address.section, {
      limit: HISTORY_LIMIT,
    });
    return formatHistory(address.identifier, address.section, revisions);
  }

  async version(
    call: TaskStateCall,
    address: Extract<TaskAddress, { kind: "version" }>,
  ): Promise<string> {
    const { state } = await this.open(call, address.identifier);
    const revision = await state.readVersion(address.identifier, address.section, address.version);
    return revision.body;
  }

  async milestones(call: TaskStateCall, identifier: string): Promise<string> {
    const { milestones } = await this.open(call, identifier);
    const log = await milestones.list(identifier, { limit: MILESTONE_LOG_LIMIT });
    return formatMilestones(identifier, log, MILESTONE_LOG_LIMIT);
  }

  async addMilestone(call: TaskStateCall, identifier: string, source: string, content: string) {
    const body = content.trim();
    if (!body || body.length > MAX_MILESTONE_LENGTH)
      throw new ResourceError("TASK_MEMORY_INVALID_MILESTONE", source, "not-applied");
    const { milestones } = await this.open(call, identifier);
    const result = await milestones.append(identifier, { body, author: this.author() });
    this.changed(identifier);
    return result.milestone;
  }

  /** Mirror pending changes now; undefined when the project's provider keeps no mirror. */
  async sync(call: TaskStateCall, identifier: string): Promise<MirrorReport | undefined> {
    const { state } = await this.open(call, identifier);
    return state.mirror?.sync(identifier);
  }

  /**
   * The card of a task, or undefined when the project's tasks domain stays with the Linear
   * extension. Fails with AGENT_DATA_TASK_NOT_FOUND when the provider has no such task.
   */
  async findCard(call: TaskStateCall, identifier: string): Promise<Task | undefined> {
    const { tasks } = await this.open(call, identifier);
    return tasks?.get(identifier);
  }

  /** Read only State for the GUI without observing an edit version. */
  async summaryState(call: TaskStateCall, identifier: string) {
    const { state } = await this.open(call, identifier);
    return state.readSection(identifier, "state");
  }

  /** Read the panel's memory without changing the session's observed edit versions. */
  async summaryMemory(call: TaskStateCall, identifier: string) {
    const { state, milestones } = await this.open(call, identifier);
    const [section, latest] = await Promise.all([
      state.readSection(identifier, "state"),
      milestones.list(identifier, { limit: OVERVIEW_MILESTONES }),
    ]);
    return { section, milestones: latest };
  }

  /**
   * What a session bound to a task gets back after a compaction: the card, the State section and
   * the latest milestones. Each part fails on its own, and a failure names its public code. The
   * State counts as read in this session, unless it was cut, so a whole write can replace it.
   */
  async boundContext(call: TaskStateCall, identifier: string): Promise<BoundContext> {
    const stores = await this.open(call, identifier);
    const base = issueSource(identifier);
    const settle = async <T>(source: string, run: () => Promise<T>): Promise<Part<T>> => {
      try {
        return { ok: true, value: await run() };
      } catch (error) {
        return { ok: false, code: failureCode(error, source) };
      }
    };
    const stateSource = sectionSource(identifier, "state");
    const { tasks } = stores;
    const [card, state, milestones] = await Promise.all([
      tasks ? settle(base, () => tasks.get(identifier)) : undefined,
      settle(stateSource, async () => {
        const section = await stores.state.readSection(identifier, "state");
        const body = section?.body ?? "";
        const truncated = body.length > STATE_LIMIT;
        const version = section?.version ?? 0;
        if (!truncated) this.observed.set(this.observedKey(stores, stateSource), version);
        return { body: truncated ? body.slice(0, STATE_LIMIT) : body, version, truncated };
      }),
      settle(`${base}/milestones`, () =>
        stores.milestones.list(identifier, { limit: BOUND_MILESTONES }),
      ),
    ]);
    return { identifier, ...(card ? { card } : {}), state, milestones };
  }
}
