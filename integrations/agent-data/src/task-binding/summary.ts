import { failureCode, type TaskState } from "#agent-data/task-state/service.ts";
import { MAX_SECTION_LENGTH } from "#agent-data/task-state/task-error.ts";
import { issueSource } from "#agent-data/task-state/address.ts";
import { parseTaskState } from "./summary-parser.ts";

export const SUMMARY_STATUS = "agent-data-task-summary";
export const STATE_STATUS = "agent-data-task-state";
export const SUMMARY_COMMAND = "agent-data-task-panel";
const POLL_MS = 5000;
// Leave room for JSON escaping in the surrounding RPC record.
const MAX_PAYLOAD_BYTES = 16 * 1024;
const READ_TIMEOUT_MS = 10000;
const MAX_STATE_LENGTH = 6000;
const MAX_TEXT_LENGTH = 500;
const MAX_STEPS = 30;

type SummaryContext = {
  readonly mode: string;
  readonly cwd: string;
  readonly sessionManager: { getSessionId(): string };
  readonly ui: { setStatus(key: string, value: string): void };
};

type Summary = {
  title: string | null;
  status: string | null;
  state: {
    text: string;
    savedAt: string;
    activity: { kind: "current" | "waiting"; text: string } | null;
    steps: { text: string; done: boolean }[];
    truncated: boolean;
  } | null;
  milestones: { text: string; createdAt: string }[];
};

async function withDeadline<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("TASK_SUMMARY_TIMEOUT")), READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const SAFE_CODES = new Set([
  "TASK_MEMORY_FAILED",
  "TASK_MEMORY_CONFLICT",
  "TASK_MEMORY_VERSION_NOT_FOUND",
  "TASK_ISSUE_NOT_FOUND",
  "TASK_MEMORY_INVALID_ADDRESS",
  "TASK_MEMORY_NOT_CONFIGURED",
  "TASK_MEMORY_UNAUTHORIZED",
  "TASK_MEMORY_UNAVAILABLE",
  "TASK_MEMORY_REQUEST_FAILED",
  "TASK_MEMORY_FUNCTION_FAILED",
  "TASK_SYNC_BUSY",
  "TASK_MEMORY_COMMIT_FAILED",
  "TASK_MEMORY_LOCK_TIMEOUT",
  "TASK_MEMORY_CORRUPT_FILE",
  "TASK_MEMORY_CONFIG_INVALID",
]);

function summaryFailure(error: unknown, task: string): string {
  if (error instanceof Error && error.message === "TASK_SUMMARY_TIMEOUT")
    return "TASK_SUMMARY_TIMEOUT";
  const code = failureCode(error, issueSource(task));
  return SAFE_CODES.has(code) ? code : "TASK_MEMORY_FAILED";
}

type Phase = "unbound" | "loading" | "ready" | "error";

/** RPC-only panel snapshots, scoped to one session and binding incarnation. */
export class TaskSummary {
  private context: SummaryContext | undefined;
  private task: string | undefined;
  private generation = 0;
  private incarnation = 0;
  private revision = 0;
  private stateRevision = 0;
  private stateRequest = 0;
  private opened = false;
  private timer: NodeJS.Timeout | undefined;
  private summary: Summary | null = null;
  private active = false;
  private queued = false;
  private queuedCard = false;

  constructor(private readonly state: TaskState) {}

  bind(context: SummaryContext, task: string | undefined): void {
    if (context.mode !== "rpc") return;
    this.context = context;
    this.task = task;
    this.generation++;
    this.incarnation++;
    this.summary = null;
    this.active = false;
    this.queued = false;
    this.queuedCard = false;
    this.cancelTimer();
    this.send(task ? "loading" : "unbound");
    if (task && this.opened) void this.refresh(true);
    else if (task) void this.loadClosedCard(context, task, this.generation);
  }

  command(action: string, sessionId: string, incarnation: number, requestId?: string): void {
    if (
      sessionId !== this.context?.sessionManager.getSessionId() ||
      incarnation !== this.incarnation
    )
      return;
    if (action === "close") {
      this.opened = false;
      this.generation++;
      this.active = false;
      this.queued = false;
      this.queuedCard = false;
      this.cancelTimer();
      return;
    }
    if (action === "state") {
      if (this.opened && requestId && /^[A-Za-z0-9_-]{1,32}$/.test(requestId))
        void this.loadState(requestId);
      return;
    }
    if (action !== "open" && action !== "retry") return;
    this.opened = true;
    void this.refresh(true);
  }

  changed(identifier: string): void {
    if (this.opened && this.task === identifier) void this.refresh(false);
  }

  stop(): void {
    this.generation++;
    this.cancelTimer();
    this.context = undefined;
    this.opened = false;
  }

  private async loadState(requestId: string): Promise<void> {
    const context = this.context;
    const task = this.task;
    if (!context || !task) return;
    const generation = this.generation;
    const request = ++this.stateRequest;
    const valid = () =>
      this.context === context && this.generation === generation && this.stateRequest === request;
    const send = (
      phase: "loading" | "ready" | "error",
      text: string | null,
      savedAt: string | null,
      truncated: boolean,
      error: string | null,
    ) => {
      const payload = JSON.stringify({
        version: 1,
        sessionId: context.sessionManager.getSessionId(),
        incarnation: this.incarnation,
        revision: ++this.stateRevision,
        taskId: task,
        requestId,
        phase,
        text,
        savedAt,
        truncated,
        error: error ? { code: error } : null,
      });
      // Account for outer RPC escaping, leaving headroom under the 8 MiB WebSocket limit.
      const record = JSON.stringify({
        type: "extension_ui_request",
        id: "00000000-0000-0000-0000-000000000000",
        method: "setStatus",
        statusKey: STATE_STATUS,
        statusText: payload,
      });
      if (Buffer.byteLength(record, "utf8") + 1 > 2 * 1024 * 1024)
        throw new Error("TASK_SUMMARY_TOO_LARGE");
      context.ui.setStatus(STATE_STATUS, payload);
    };
    send("loading", null, null, false, null);
    try {
      const section = await withDeadline(this.state.summaryState({ cwd: context.cwd }, task));
      if (!valid()) return;
      const body = section?.body ?? "";
      const bounded = body.slice(0, MAX_SECTION_LENGTH);
      send(
        "ready",
        bounded,
        section?.updatedAt.slice(0, MAX_TEXT_LENGTH) ?? null,
        body.length > MAX_SECTION_LENGTH,
        null,
      );
    } catch (error) {
      if (valid()) send("error", null, null, false, summaryFailure(error, task));
    }
  }

  private async loadClosedCard(
    context: SummaryContext,
    task: string,
    generation: number,
  ): Promise<void> {
    try {
      const card = await withDeadline(this.state.findCard({ cwd: context.cwd }, task));
      if (generation !== this.generation || this.opened) return;
      this.summary = {
        title: card?.title.slice(0, MAX_TEXT_LENGTH) ?? null,
        status: card?.status.slice(0, MAX_TEXT_LENGTH) ?? null,
        state: null,
        milestones: [],
      };
      this.send("ready");
    } catch (error) {
      if (generation === this.generation && !this.opened)
        this.send("error", summaryFailure(error, task));
    }
  }

  private cancelTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    this.cancelTimer();
    if (this.opened && this.task) this.timer = setTimeout(() => void this.refresh(false), POLL_MS);
  }

  private async refresh(card: boolean): Promise<void> {
    const context = this.context;
    const task = this.task;
    if (!context || !task || !this.opened) return;
    if (this.active) {
      this.queued = true;
      this.queuedCard ||= card;
      return;
    }
    this.cancelTimer();
    this.active = true;
    const generation = this.generation;
    if (!this.summary) this.send("loading");
    let succeeded = false;
    try {
      const [memoryResult, cardResult] = await Promise.allSettled([
        withDeadline(this.state.summaryMemory({ cwd: context.cwd }, task)),
        card
          ? withDeadline(this.state.findCard({ cwd: context.cwd }, task))
          : Promise.resolve(undefined),
      ]);
      if (generation !== this.generation) return;
      const taskCard = cardResult.status === "fulfilled" ? cardResult.value : undefined;
      if (taskCard)
        this.summary = {
          title: taskCard.title.slice(0, MAX_TEXT_LENGTH),
          status: taskCard.status.slice(0, MAX_TEXT_LENGTH),
          state: this.summary?.state ?? null,
          milestones: this.summary?.milestones ?? [],
        };
      if (memoryResult.status === "rejected") throw memoryResult.reason;
      const memory = memoryResult.value;
      const section = memory.section;
      const parsed = section ? parseTaskState(section.body) : null;
      const state =
        section && parsed
          ? {
              text: section.body.slice(0, MAX_STATE_LENGTH),
              savedAt: section.updatedAt.slice(0, MAX_TEXT_LENGTH),
              activity: parsed.activity && {
                ...parsed.activity,
                text: parsed.activity.text.slice(0, MAX_TEXT_LENGTH),
              },
              steps: parsed.steps
                .slice(0, MAX_STEPS)
                .map((step) => ({ ...step, text: step.text.slice(0, MAX_TEXT_LENGTH) })),
              truncated:
                section.body.length > MAX_STATE_LENGTH ||
                parsed.steps.length > MAX_STEPS ||
                parsed.steps.some((step) => step.text.length > MAX_TEXT_LENGTH) ||
                (parsed.activity?.text.length ?? 0) > MAX_TEXT_LENGTH,
            }
          : null;
      this.summary = {
        title: taskCard?.title.slice(0, MAX_TEXT_LENGTH) ?? this.summary?.title ?? null,
        status: taskCard?.status.slice(0, MAX_TEXT_LENGTH) ?? this.summary?.status ?? null,
        state,
        milestones: memory.milestones.map((milestone) => ({
          text: milestone.body.slice(0, MAX_TEXT_LENGTH),
          createdAt: milestone.createdAt.slice(0, MAX_TEXT_LENGTH),
        })),
      };
      if (cardResult.status === "rejected") throw cardResult.reason;
      succeeded = true;
      this.send("ready");
    } catch (error) {
      if (generation === this.generation) this.send("error", summaryFailure(error, task));
    } finally {
      if (generation === this.generation) {
        this.active = false;
        if (this.queued) {
          this.queued = false;
          const card = this.queuedCard;
          this.queuedCard = false;
          void this.refresh(card);
        } else if (succeeded) this.schedule();
      }
    }
  }

  private send(phase: Phase, error?: string): void {
    const context = this.context;
    if (!context) return;
    const payload = {
      version: 1,
      sessionId: context.sessionManager.getSessionId(),
      incarnation: this.incarnation,
      revision: ++this.revision,
      phase,
      view: this.opened ? "full" : "card",
      taskId: this.task ?? null,
      summary: this.summary,
      error: error ? { code: error } : null,
    };
    let encoded = JSON.stringify(payload);
    if (Buffer.byteLength(encoded, "utf8") > MAX_PAYLOAD_BYTES && payload.summary) {
      const state = payload.summary.state;
      payload.summary = {
        ...payload.summary,
        state: state ? { ...state, steps: [...state.steps], truncated: true } : null,
        milestones: [...payload.summary.milestones],
      };
      while (Buffer.byteLength(encoded, "utf8") > MAX_PAYLOAD_BYTES) {
        const reduced = payload.summary.state;
        if (reduced?.steps.length) reduced.steps.pop();
        else if (reduced?.text)
          reduced.text = reduced.text.slice(0, Math.floor(reduced.text.length / 2));
        else if (reduced?.activity) reduced.activity = null;
        else if (payload.summary.milestones.length) payload.summary.milestones.pop();
        else break;
        encoded = JSON.stringify(payload);
      }
    }
    context.ui.setStatus(SUMMARY_STATUS, encoded);
  }
}
