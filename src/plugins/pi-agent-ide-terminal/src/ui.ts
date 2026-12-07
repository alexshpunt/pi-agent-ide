import { Box, Container } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

import {
  NOTICE_OUTPUT_CHARS,
  noticeSnapshot,
} from "#src/plugins/pi-agent-ide-terminal/src/output-limits.ts";
import { renderTerminalResult } from "#src/plugins/pi-agent-ide-terminal/src/renderer.ts";
import type { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import type {
  TerminalSession,
  TerminalSessionSnapshot,
} from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

const COMPLETION_DELAY_MS = 120;
const DEFAULT_STALE_INTERVAL_MS = 120_000;

/** Delivers background terminal completion messages separately from the shared process UI. */
export class TerminalUi {
  readonly #pending = new Map<string, TerminalSession>();
  #deliveryTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #staleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #overdue = new Set<string>();
  #context: ExtensionContext | undefined;
  #closed = false;
  readonly #removeManagerListeners: readonly (() => void)[];

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly manager: TerminalSessionManager,
    private readonly staleIntervalMs = DEFAULT_STALE_INTERVAL_MS,
  ) {
    // Keep historical visible messages readable; new delivery uses UI-only linked entries.
    pi.registerMessageRenderer("terminal-stale", (message, { expanded }, theme) =>
      renderStale(message.details, expanded, theme),
    );
    pi.registerMessageRenderer("terminal-completion", (message, { expanded }, theme) =>
      renderCompletion(message.details, expanded, theme),
    );
    pi.registerEntryRenderer("terminal-stale-display", (entry, { expanded }, theme) =>
      renderStale(entry.data, expanded, theme),
    );
    pi.registerEntryRenderer("terminal-completion-display", (entry, { expanded }, theme) =>
      renderCompletion(entry.data, expanded, theme),
    );
    this.#removeManagerListeners = [
      manager.onDidChange((session) => this.#refreshStaleTimer(session)),
      manager.onDidComplete((session) => {
        this.#clearStaleTimer(session.id);
        if (session.background) this.#queueCompletion(session);
      }),
    ];
  }

  bind(context: ExtensionContext): void {
    this.#context = context;
    // A retained manager can finish work while the previous UI is being replaced.
    for (const snapshot of this.manager.list()) {
      const session = this.manager.getById(snapshot.id);
      if (session === undefined || !session.background) continue;
      if (session.status === "running") this.#refreshStaleTimer(session);
      else if (session.status !== "stopping") this.#queueCompletion(session);
    }
  }

  /** Deliver deferred stale notices after Pi has fully settled. */
  onAgentSettled(context: ExtensionContext): void {
    this.#context = context;
    for (const id of [...this.#overdue]) {
      this.#overdue.delete(id);
      const session = this.manager.getById(id);
      if (session !== undefined) this.#refreshStaleTimer(session, true);
    }
  }

  /** Notify the agent when an aborted tool result may no longer be deliverable. */
  notifyWaitTransition(session: TerminalSession): void {
    const snapshot = this.#snapshot(session);
    this.pi.sendMessage(
      {
        customType: "terminal-wait-transition",
        display: false,
        content: `Terminal wait ended; ${snapshot.source} is still running in background. Read it to inspect output, then use write or insert to send input.`,
        details: snapshot,
      },
      { triggerTurn: true, deliverAs: "steer" },
    );
  }

  /**
   * Stop a terminal because the user asked for it in a GUI, keeping its output and exit status.
   *
   * The TUI's Stop deletes the terminal, which marks its completion as delivered first, so the
   * agent is never woken for something the user did. A GUI stop keeps the session but behaves the
   * same way: no completion message and no model turn. Only a UI entry is saved, so the history
   * can still show how the terminal ended. A terminal that already ended is left as it is.
   */
  async stopByUser(session: TerminalSession): Promise<void> {
    const quiet =
      session.background && session.status === "running" && !session.completionDelivered;
    if (quiet) session.completionDelivered = true;
    try {
      await this.manager.stop(session.source);
    } catch (error) {
      // The stop did not happen: the terminal still ends on its own, and the agent must hear of it.
      if (quiet && session.status === "running") session.completionDelivered = false;
      throw error;
    }
    if (!quiet || this.#closed) return;
    this.#pending.delete(session.id);
    const snapshot = this.#snapshot(session);
    const owner = this.#visibleOwner(snapshot).parentToolCallId;
    this.pi.appendEntry("terminal-completion-display", {
      sessions: [snapshot],
      ...(owner === undefined ? {} : { parentToolCallId: owner }),
    });
  }

  dispose(): void {
    this.#closed = true;
    if (this.#deliveryTimer !== undefined) clearTimeout(this.#deliveryTimer);
    this.#deliveryTimer = undefined;
    this.#pending.clear();
    for (const timer of this.#staleTimers.values()) clearTimeout(timer);
    this.#staleTimers.clear();
    this.#overdue.clear();
    this.#context = undefined;
    for (const removeListener of this.#removeManagerListeners) removeListener();
  }

  #refreshStaleTimer(session: TerminalSession, checkNow = false): void {
    this.#clearStaleTimer(session.id);
    if (
      this.#closed ||
      session.staleReminderDelivered ||
      !session.background ||
      session.status !== "running"
    )
      return;
    const snapshot = this.#snapshot(session);
    const remaining = Math.max(0, this.staleIntervalMs - snapshot.idleMs);
    if (checkNow && remaining === 0) {
      this.#handleStale(session);
      return;
    }
    this.#staleTimers.set(
      session.id,
      setTimeout(() => this.#handleStale(session), remaining),
    );
  }

  #handleStale(session: TerminalSession): void {
    this.#staleTimers.delete(session.id);
    if (
      this.#closed ||
      session.staleReminderDelivered ||
      session.status !== "running" ||
      !session.background
    )
      return;
    if (this.#context?.isIdle() !== true) {
      this.#overdue.add(session.id);
      return;
    }
    session.staleReminderDelivered = true;
    const snapshot = this.#snapshot(session);
    this.pi.sendMessage(
      {
        customType: "terminal-stale",
        display: false,
        content: formatStaleMessage(snapshot),
        details: snapshot,
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    this.pi.appendEntry("terminal-stale-display", { ...snapshot, ...this.#visibleOwner(snapshot) });
  }

  /** Snapshot for a notice. It is persisted in the session, so it keeps only the shown excerpt. */
  #snapshot(session: TerminalSession): TerminalSessionSnapshot {
    // The process manager can be an instance retained from before origin metadata existed.
    return noticeSnapshot({
      ...this.manager.snapshot(session),
      ...(session.origin === undefined ? {} : { origin: session.origin }),
    });
  }
  #visibleOwner(snapshot: TerminalSessionSnapshot): { readonly parentToolCallId?: string } {
    const origin = snapshot.origin;
    // Retained processes may outlive their session. Never attach them to a reused call ID.
    return origin !== undefined && origin.sessionId === this.#context?.sessionManager.getSessionId()
      ? { parentToolCallId: origin.parentToolCallId }
      : {};
  }
  #clearStaleTimer(id: string): void {
    const timer = this.#staleTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    this.#staleTimers.delete(id);
    this.#overdue.delete(id);
  }

  #queueCompletion(session: TerminalSession): void {
    if (this.#closed || session.completionDelivered) return;
    this.#pending.set(session.id, session);
    if (this.#deliveryTimer !== undefined) return;
    this.#deliveryTimer = setTimeout(() => {
      this.#deliveryTimer = undefined;
      const sessions = [...this.#pending.values()].filter(
        (candidate) => !candidate.completionDelivered,
      );
      this.#pending.clear();
      if (this.#closed || sessions.length === 0) return;
      for (const completed of sessions) completed.completionDelivered = true;
      const snapshots = sessions.map((completed) => this.#snapshot(completed));
      this.pi.sendMessage(
        {
          customType: "terminal-completion",
          display: false,
          content: formatCompletionMessage(snapshots),
          details: { sessions: snapshots },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
      const groups = new Map<string | undefined, TerminalSessionSnapshot[]>();
      for (const snapshot of snapshots) {
        const owner = this.#visibleOwner(snapshot).parentToolCallId;
        const group = groups.get(owner) ?? [];
        group.push(snapshot);
        groups.set(owner, group);
      }
      for (const [parentToolCallId, sessions] of groups) {
        this.pi.appendEntry("terminal-completion-display", {
          sessions,
          ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
        });
      }
    }, COMPLETION_DELAY_MS);
  }
}

function renderStale(details: unknown, expanded: boolean, theme: Theme): Box {
  const content = new Container();
  if (isTerminalSessionSnapshot(details))
    content.addChild(renderTerminalResult(details, expanded, theme, "stale · inspect session"));
  const card = new Box(1, 1, (line) => theme.bg("toolPendingBg", line));
  card.addChild(content);
  return card;
}

function renderCompletion(details: unknown, expanded: boolean, theme: Theme): Box {
  const content = new Container();
  for (const session of completionSnapshots(details))
    content.addChild(renderTerminalResult(session, expanded, theme));
  const card = new Box(1, 1, (line) => theme.bg("toolSuccessBg", line));
  card.addChild(content);
  return card;
}
function completionSnapshots(details: unknown): readonly TerminalSessionSnapshot[] {
  if (!isRecord(details) || !Array.isArray(details.sessions)) return [];
  return details.sessions.filter(isTerminalSessionSnapshot);
}
function isTerminalSessionSnapshot(value: unknown): value is TerminalSessionSnapshot {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.source === "string" &&
    typeof value.command === "string" &&
    typeof value.cwd === "string" &&
    typeof value.shell === "string" &&
    typeof value.background === "boolean" &&
    typeof value.status === "string" &&
    typeof value.startedAt === "number" &&
    typeof value.elapsedMs === "number" &&
    typeof value.output === "string"
  );
}
function formatCompletionMessage(sessions: readonly TerminalSessionSnapshot[]): string {
  const heading =
    sessions.length === 1 ? "Background terminal completed:" : "Background terminals completed:";
  return `${heading}\n${sessions
    .map((session) => {
      const exit = session.exitCode === undefined ? "" : `, exit ${session.exitCode}`;
      const reason =
        session.completionReason === undefined ? "" : `, reason ${session.completionReason}`;
      const excerpt = session.output.trimEnd().slice(-NOTICE_OUTPUT_CHARS);
      return `- ${session.source}: ${session.status}${exit}${reason}, ${formatElapsed(session.elapsedMs)}\n${excerpt || "(no output)"}`;
    })
    .join("\n")}`;
}
function formatStaleMessage(session: TerminalSessionSnapshot): string {
  const excerpt = session.output.trimEnd().slice(-NOTICE_OUTPUT_CHARS);
  return `Background terminal ${session.source} has produced no output for ${formatElapsed(session.idleMs)}. Inspect it with read. If it is healthy, keep waiting; otherwise send input or stop it.\n${excerpt || "(no output)"}`;
}

function formatElapsed(milliseconds: number): string {
  return milliseconds < 1_000
    ? `${milliseconds}ms`
    : `${(milliseconds / 1_000).toFixed(milliseconds < 10_000 ? 1 : 0)}s`;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
