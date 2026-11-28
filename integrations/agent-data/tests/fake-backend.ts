import { AgentDataError } from "#agent-data/errors.ts";
import {
  type IssueRow,
  type MilestoneRow,
  type SectionRow,
  type SyncRow,
  type TaskMemoryBackend,
  UnknownIssue,
} from "#agent-data/supabase/client.ts";

/** In-memory backend with the compare-and-swap rules of task_memory_section_write. */
export class FakeBackend implements TaskMemoryBackend {
  /** Identifier to issue id for the issues Linear knows. When `open`, every identifier resolves. */
  readonly linear = new Map<string, string>();
  open = false;
  readonly issues = new Map<string, IssueRow>();
  readonly sectionsByIssue = new Map<string, Map<string, SectionRow>>();
  readonly revisionsByKey = new Map<string, SectionRow[]>();
  readonly milestoneRows: (MilestoneRow & { issue_id: string })[] = [];
  readonly calls: string[] = [];
  syncBusy = false;
  syncErrors: string[] = [];

  async findIssue(identifier: string) {
    await Promise.resolve();
    this.calls.push(`findIssue ${identifier}`);
    return [...this.issues.values()].find((issue) => issue.identifier === identifier) ?? null;
  }

  async resolveIssue(identifier: string) {
    await Promise.resolve();
    this.calls.push(`resolveIssue ${identifier}`);
    const id = this.linear.get(identifier) ?? (this.open ? `id-${identifier}` : undefined);
    if (!id) throw new AgentDataError("AGENT_DATA_TASK_NOT_FOUND", identifier);
    const row: IssueRow = {
      issue_id: id,
      identifier,
      url: `https://linear.app/x/issue/${identifier}`,
      last_sync_at: null,
      last_sync_error: null,
      attachment_synced_at: null,
    };
    this.issues.set(id, row);
    return row;
  }

  private known(issueId: string) {
    if (!this.issues.has(issueId)) throw new UnknownIssue();
  }

  async sections(issueId: string) {
    await Promise.resolve();
    return [...(this.sectionsByIssue.get(issueId)?.values() ?? [])].map(({ body, ...meta }) => ({
      ...meta,
      length: body.length,
    }));
  }

  async section(issueId: string, section: string) {
    await Promise.resolve();
    return this.sectionsByIssue.get(issueId)?.get(section) ?? null;
  }

  async writeSection(
    issueId: string,
    section: string,
    body: string,
    expected: number,
    author: string,
  ) {
    await Promise.resolve();
    this.calls.push(`write ${section} ${expected}`);
    this.known(issueId);
    const map = this.sectionsByIssue.get(issueId) ?? new Map<string, SectionRow>();
    this.sectionsByIssue.set(issueId, map);
    const current = map.get(section);
    const currentVersion = current?.version ?? 0;
    if (currentVersion !== expected)
      return { status: "conflict" as const, version: currentVersion };
    if (current && current.body === body)
      return { status: "unchanged" as const, version: currentVersion };
    const row: SectionRow = {
      section,
      body,
      version: currentVersion + 1,
      updated_at: new Date().toISOString(),
      updated_by: author,
      synced_version: null,
      synced_at: null,
    };
    map.set(section, row);
    const key = `${issueId}/${section}`;
    this.revisionsByKey.set(key, [...(this.revisionsByKey.get(key) ?? []), row]);
    return { status: "ok" as const, version: row.version };
  }

  async revisions(issueId: string, section: string, limit: number) {
    await Promise.resolve();
    return [...(this.revisionsByKey.get(`${issueId}/${section}`) ?? [])]
      .reverse()
      .slice(0, limit)
      .map((row) => ({
        version: row.version,
        updated_at: row.updated_at,
        updated_by: row.updated_by,
        length: row.body.length,
      }));
  }

  async revision(issueId: string, section: string, version: number) {
    await Promise.resolve();
    return (
      this.revisionsByKey.get(`${issueId}/${section}`)?.find((row) => row.version === version) ??
      null
    );
  }

  async addMilestone(issueId: string, body: string, author: string) {
    await Promise.resolve();
    this.known(issueId);
    const row = {
      issue_id: issueId,
      milestone_id: this.milestoneRows.length + 1,
      body,
      created_at: new Date().toISOString(),
      created_by: author,
      synced_at: null,
    };
    this.milestoneRows.push(row);
    return { milestone_id: row.milestone_id, created_at: row.created_at };
  }

  async milestones(issueId: string, limit: number) {
    await Promise.resolve();
    return this.milestoneRows.filter((row) => row.issue_id === issueId).slice(-limit);
  }

  async sync(issueId: string): Promise<SyncRow> {
    await Promise.resolve();
    this.calls.push(`sync ${issueId}`);
    if (this.syncBusy) throw new AgentDataError("AGENT_DATA_SYNC_BUSY", "busy");
    return {
      issues: 1,
      comments_created: 1,
      comments_updated: 0,
      batches: 0,
      attachments: 1,
      errors: this.syncErrors.map((error) => ({ issue_id: issueId, error })),
    };
  }
}
