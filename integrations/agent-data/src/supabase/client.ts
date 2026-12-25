import {
  AgentDataError,
  type AgentDataEffect,
  type AgentDataErrorCode,
} from "#agent-data/errors.ts";
import type { SupabaseConfig } from "./config.ts";

export interface IssueRow {
  readonly issue_id: string;
  readonly identifier: string | null;
  readonly url: string | null;
  readonly last_sync_at: string | null;
  readonly last_sync_error: string | null;
  readonly attachment_synced_at: string | null;
}

export interface SectionMetaRow {
  readonly section: string;
  readonly version: number;
  readonly updated_at: string;
  readonly updated_by: string;
  readonly synced_version: number | null;
  readonly synced_at: string | null;
  readonly length: number;
}

export interface SectionRow {
  readonly section: string;
  readonly body: string;
  readonly version: number;
  readonly updated_at: string;
  readonly updated_by: string;
  readonly synced_version: number | null;
  readonly synced_at: string | null;
}

export interface RevisionMetaRow {
  readonly version: number;
  readonly updated_at: string;
  readonly updated_by: string;
  readonly length: number;
}

export interface RevisionRow {
  readonly section: string;
  readonly version: number;
  readonly body: string;
  readonly updated_at: string;
  readonly updated_by: string;
}

export interface MilestoneRow {
  readonly milestone_id: number;
  readonly body: string;
  readonly created_at: string;
  readonly created_by: string;
  readonly synced_at: string | null;
}

export interface WriteOutcome {
  readonly status: "ok" | "unchanged" | "conflict";
  readonly version: number;
}

export interface SyncRow {
  readonly issues: number;
  readonly comments_created: number;
  readonly comments_updated: number;
  readonly batches: number;
  readonly attachments: number;
  readonly errors: readonly { readonly issue_id: string; readonly error: string }[];
}

/** The storage operations task memory needs; the Supabase client implements it, tests fake it. */
export interface TaskMemoryBackend {
  findIssue(identifier: string, signal?: AbortSignal): Promise<IssueRow | null>;
  /** Look the issue up in Linear and register it; fails with AGENT_DATA_TASK_NOT_FOUND. */
  resolveIssue(identifier: string, signal?: AbortSignal): Promise<IssueRow>;
  sections(issueId: string, signal?: AbortSignal): Promise<readonly SectionMetaRow[]>;
  section(issueId: string, section: string, signal?: AbortSignal): Promise<SectionRow | null>;
  writeSection(
    issueId: string,
    section: string,
    body: string,
    expectedVersion: number,
    author: string,
    signal?: AbortSignal,
  ): Promise<WriteOutcome>;
  revisions(
    issueId: string,
    section: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<readonly RevisionMetaRow[]>;
  revision(
    issueId: string,
    section: string,
    version: number,
    signal?: AbortSignal,
  ): Promise<RevisionRow | null>;
  addMilestone(
    issueId: string,
    body: string,
    author: string,
    signal?: AbortSignal,
  ): Promise<{ milestone_id: number; created_at: string }>;
  milestones(
    issueId: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<readonly MilestoneRow[]>;
  sync(issueId: string, signal?: AbortSignal): Promise<SyncRow>;
}

/** The registered issue is not known to the database; the cached row may be stale. */
export class UnknownIssue extends Error {
  constructor() {
    super("TASK_ISSUE_UNKNOWN");
    this.name = "UnknownIssue";
  }
}

function failure(
  code: AgentDataErrorCode,
  effect: AgentDataEffect,
  detail?: string,
): AgentDataError {
  return new AgentDataError(code, detail ?? code, effect);
}

const REQUEST_TIMEOUT_MS = 30_000;
const SYNC_TIMEOUT_MS = 150_000;

/** Supabase PostgREST RPC and Edge Function client authorized with a secret API key. */
export class SupabaseTaskMemory implements TaskMemoryBackend {
  private readonly config: () => Promise<SupabaseConfig | undefined>;
  private readonly fetchImpl: typeof fetch;

  constructor(config: () => Promise<SupabaseConfig | undefined>, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  private async request(
    url: (config: SupabaseConfig) => string,
    body: unknown,
    options: {
      readonly mutating: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<{ status: number; value: unknown }> {
    const config = await this.config();
    if (!config) throw failure("AGENT_DATA_NOT_CONFIGURED", "not-applied");
    options.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.fetchImpl(url(config), {
        method: "POST",
        // Secret keys go on `apikey` only: an Authorization header would be parsed as a JWT.
        headers: { apikey: config.secretKey, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw failure(
        "AGENT_DATA_UNAVAILABLE",
        options.mutating ? "unknown" : "not-applied",
        String(error),
      );
    }
    const text = await response.text();
    let value: unknown = null;
    if (text) {
      try {
        value = JSON.parse(text);
      } catch {
        value = text;
      }
    }
    if (response.status === 401 || response.status === 403)
      throw failure("AGENT_DATA_UNAUTHORIZED", "not-applied", text.slice(0, 300));
    return { status: response.status, value };
  }

  private async rpc<T>(
    name: string,
    args: Record<string, unknown>,
    mutating: boolean,
    signal?: AbortSignal,
  ): Promise<T> {
    const { status, value } = await this.request(
      (config) => `${config.supabaseUrl}/rest/v1/rpc/${name}`,
      args,
      { mutating, signal },
    );
    if (status >= 200 && status < 300) return value as T;
    const message =
      value && typeof value === "object" ? (value as { message?: unknown }).message : undefined;
    if (message === "TASK_ISSUE_UNKNOWN") throw new UnknownIssue();
    // PostgREST rejects a request before running a function on 4xx; 5xx can follow a partial run.
    throw failure(
      "AGENT_DATA_REQUEST_FAILED",
      !mutating || (status >= 400 && status < 500) ? "not-applied" : "unknown",
      `${name} HTTP ${status}: ${JSON.stringify(value).slice(0, 300)}`,
    );
  }

  private async callFunction(
    body: Record<string, unknown>,
    mutating: boolean,
    signal?: AbortSignal,
    timeoutMs?: number,
  ) {
    const { status, value } = await this.request(
      (config) => `${config.supabaseUrl}/functions/v1/task-memory`,
      body,
      { mutating, signal, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
    );
    if (status >= 200 && status < 300) return value;
    const error =
      value && typeof value === "object" ? (value as { error?: unknown }).error : undefined;
    const effect: AgentDataEffect = status >= 500 ? "unknown" : "not-applied";
    if (error === "TASK_ISSUE_NOT_FOUND") throw failure("AGENT_DATA_TASK_NOT_FOUND", effect);
    if (error === "TASK_SYNC_BUSY") throw failure("AGENT_DATA_SYNC_BUSY", effect);
    throw failure(
      "AGENT_DATA_SERVICE_FAILED",
      mutating && status >= 500 ? "unknown" : "not-applied",
      `HTTP ${status}: ${JSON.stringify(value).slice(0, 300)}`,
    );
  }

  findIssue(identifier: string, signal?: AbortSignal) {
    return this.rpc<IssueRow | null>(
      "task_memory_issue",
      { p_identifier: identifier },
      false,
      signal,
    );
  }

  async resolveIssue(identifier: string, signal?: AbortSignal) {
    const value = await this.callFunction({ action: "resolve", identifier }, true, signal);
    if (!value || typeof value !== "object" || typeof (value as IssueRow).issue_id !== "string")
      throw failure("AGENT_DATA_SERVICE_FAILED", "unknown", "resolve returned no issue");
    return value as IssueRow;
  }

  sections(issueId: string, signal?: AbortSignal) {
    return this.rpc<SectionMetaRow[]>(
      "task_memory_sections",
      { p_issue_id: issueId },
      false,
      signal,
    );
  }

  section(issueId: string, section: string, signal?: AbortSignal) {
    return this.rpc<SectionRow | null>(
      "task_memory_section",
      { p_issue_id: issueId, p_section: section },
      false,
      signal,
    );
  }

  writeSection(
    issueId: string,
    section: string,
    body: string,
    expectedVersion: number,
    author: string,
    signal?: AbortSignal,
  ) {
    return this.rpc<WriteOutcome>(
      "task_memory_section_write",
      {
        p_issue_id: issueId,
        p_section: section,
        p_body: body,
        p_expected_version: expectedVersion,
        p_author: author,
      },
      true,
      signal,
    );
  }

  revisions(issueId: string, section: string, limit: number, signal?: AbortSignal) {
    return this.rpc<RevisionMetaRow[]>(
      "task_memory_revisions",
      { p_issue_id: issueId, p_section: section, p_limit: limit },
      false,
      signal,
    );
  }

  revision(issueId: string, section: string, version: number, signal?: AbortSignal) {
    return this.rpc<RevisionRow | null>(
      "task_memory_revision",
      { p_issue_id: issueId, p_section: section, p_version: version },
      false,
      signal,
    );
  }

  addMilestone(issueId: string, body: string, author: string, signal?: AbortSignal) {
    return this.rpc<{ milestone_id: number; created_at: string }>(
      "task_memory_milestone_add",
      { p_issue_id: issueId, p_body: body, p_author: author },
      true,
      signal,
    );
  }

  milestones(issueId: string, limit: number, signal?: AbortSignal) {
    return this.rpc<MilestoneRow[]>(
      "task_memory_milestones",
      { p_issue_id: issueId, p_limit: limit },
      false,
      signal,
    );
  }

  async sync(issueId: string, signal?: AbortSignal) {
    return (await this.callFunction(
      { action: "sync", issue_id: issueId },
      true,
      signal,
      SYNC_TIMEOUT_MS,
    )) as SyncRow;
  }
}
