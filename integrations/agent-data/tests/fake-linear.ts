import type {
  LinearIssueFilter,
  LinearOperations,
  LinearReceipt,
} from "#agent-data/linear/provider.ts";

interface Issue {
  id: string;
  title: string;
  description: string;
  status: string;
  labels: string[];
  assignee?: string;
  createdAt: string;
  updatedAt: string;
}

interface Comment {
  id: string;
  body: string;
  createdAt: string;
}

const START = Date.parse("2026-01-01T00:00:00.000Z");

/**
 * An in-memory Linear with the answers of linear-axi's operations as observed on a
 * real workspace: `get_issue`, `save_issue`, `list_comments` and `save_comment`.
 * Its text search covers titles and descriptions only, like Linear's.
 */
export class FakeLinear implements LinearOperations {
  readonly team: string;
  readonly calls: string[] = [];
  /** The next answer to every call, once, to simulate a failure. */
  failNext: LinearReceipt | undefined;
  /**
   * The category Linear reports as `statusType` for a status name, as on the real backend, whose
   * issue cards carry it (`completed`, `canceled`, `duplicate`, ...). Unset leaves it out.
   */
  statusTypes: Record<string, string> | undefined;
  private readonly stored = new Map<string, Issue>();
  private readonly comments = new Map<string, Comment[]>();
  private clock = 0;
  private counter = 0;

  constructor(team = "FAKE") {
    this.team = team;
  }

  private now(): string {
    this.clock += 1;
    return new Date(START + this.clock * 1000).toISOString();
  }

  private missing(): LinearReceipt {
    return { effect: "not-applied", error: "LINEAR_NOT_FOUND" };
  }

  private view(issue: Issue): Record<string, unknown> {
    const statusType = this.statusTypes?.[issue.status];
    return {
      ...issue,
      ...(statusType === undefined ? {} : { statusType }),
      uuid: `uuid-${issue.id}`,
      url: `https://linear.example/${issue.id}`,
      team: this.team,
    };
  }

  invoke(operation: string, input: Readonly<Record<string, unknown>>): Promise<LinearReceipt> {
    return this.answer(operation, () => this.run(operation, input));
  }

  issues(
    filter: LinearIssueFilter,
    page: { readonly limit: number; readonly cursor?: string },
  ): Promise<LinearReceipt> {
    return this.answer("issues", () => this.list(filter, page));
  }

  private answer(call: string, work: () => LinearReceipt): Promise<LinearReceipt> {
    this.calls.push(call);
    const failure = this.failNext;
    this.failNext = undefined;
    return Promise.resolve(failure ?? work());
  }

  private run(operation: string, input: Readonly<Record<string, unknown>>): LinearReceipt {
    switch (operation) {
      case "get_issue": {
        const issue = this.stored.get(String(input.id));
        // A missing issue is not-applied without a code, as on the real backend.
        return issue ? { effect: "applied", data: this.view(issue) } : { effect: "not-applied" };
      }
      case "save_issue": {
        return input.id === undefined ? this.create(input) : this.update(input);
      }
      case "list_comments": {
        if (!this.stored.has(String(input.issueId))) return this.missing();
        const all = [...(this.comments.get(String(input.issueId)) ?? [])].reverse();
        return {
          effect: "applied",
          data: { comments: all.map((c) => this.comment(c)), hasNextPage: false },
        };
      }
      case "save_comment": {
        const id = String(input.issueId);
        if (!this.stored.has(id)) return this.missing();
        const list = this.comments.get(id) ?? [];
        const comment = {
          id: `comment-${id}-${list.length + 1}`,
          body: String(input.body),
          createdAt: this.now(),
        };
        this.comments.set(id, [...list, comment]);
        return { effect: "applied", data: this.comment(comment) };
      }
      default: {
        return { effect: "not-applied", error: "LINEAR_OPERATION_UNAVAILABLE" };
      }
    }
  }

  private comment(comment: Comment): Record<string, unknown> {
    return { ...comment, author: { id: "u1", name: "linear-user" } };
  }

  private create(input: Readonly<Record<string, unknown>>): LinearReceipt {
    if (input.team !== this.team || typeof input.title !== "string")
      return { effect: "not-applied", error: "LINEAR_INVALID_OPERATION_INPUT" };
    this.counter += 1;
    const now = this.now();
    const issue: Issue = {
      id: `${this.team}-${this.counter}`,
      title: input.title,
      description: typeof input.description === "string" ? input.description : "",
      status: typeof input.state === "string" ? input.state : "Backlog",
      labels: Array.isArray(input.labels) ? (input.labels as string[]) : [],
      ...(typeof input.assignee === "string" ? { assignee: input.assignee } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.stored.set(issue.id, issue);
    return { effect: "applied", data: this.view(issue) };
  }

  private update(input: Readonly<Record<string, unknown>>): LinearReceipt {
    const issue = this.stored.get(String(input.id));
    if (!issue) return this.missing();
    if (typeof input.title === "string") issue.title = input.title;
    if (typeof input.description === "string") issue.description = input.description;
    if (typeof input.state === "string") issue.status = input.state;
    if (Array.isArray(input.labels)) issue.labels = input.labels as string[];
    if (typeof input.assignee === "string") issue.assignee = input.assignee;
    if (input.assignee === null) delete issue.assignee;
    issue.updatedAt = this.now();
    return { effect: "applied", data: this.view(issue) };
  }

  private list(
    { status, label, assignee, query = "" }: LinearIssueFilter,
    { limit, cursor }: { readonly limit: number; readonly cursor?: string },
  ): LinearReceipt {
    const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const found = [...this.stored.values()]
      .filter((issue) => {
        if (status !== undefined && !same(issue.status, status)) return false;
        if (label !== undefined && !issue.labels.some((name) => same(name, label))) return false;
        if (assignee !== undefined && issue.assignee !== assignee) return false;
        const text = `${issue.title}\n${issue.description}`.toLowerCase();
        return words.every((word) => text.includes(word));
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const offset = Number(cursor ?? 0);
    const page = found.slice(offset, offset + limit);
    const more = offset + limit < found.length;
    return {
      effect: "applied",
      data: {
        issues: page.map((issue) => this.view(issue)),
        hasNextPage: more,
        ...(more ? { cursor: String(offset + limit) } : {}),
      },
    };
  }
}
