import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Type from "typebox";
import { AgentDataError } from "#agent-data/errors.ts";
import { normalizeTaskId } from "#agent-data/identifiers.ts";
import { logDiagnostic } from "pi-agent-ide/api/diagnostic-log";
import { issueSource } from "#agent-data/task-state/address.ts";
import { formatBoundContext } from "#agent-data/task-state/bound-context.ts";
import { failureCode, type TaskState } from "#agent-data/task-state/service.ts";
import { publishBinding } from "./agents.ts";
import { BINDING_ENTRY, CONTEXT_MESSAGE, restoreBindingEntry } from "./binding.ts";
import { BoundTaskPending, type Known, publishBoundTask, statusOf } from "./pending.ts";
import { SUMMARY_COMMAND, TaskSummary } from "./summary.ts";

/** A slow provider must not hold up settling. */
const REFRESH_DEADLINE_MS = 5000;

/** What `bind_task` tells the agent after a successful bind. */
function boundText(identifier: string, card: string, note: string): string {
  return `Session bound to ${identifier}${card}.${note} After every compaction its card, State and latest milestones return to your context.`;
}

/** The text that replaces the restored context when none of it could be read. */
export function failedContextText(identifier: string, code: string): string {
  return `Compaction removed earlier messages. This session is bound to task ${identifier}, but its context could not be restored (${code}). Read ${issueSource(identifier)} yourself before you continue.`;
}

/**
 * What a binding could not publish: always logged. Outside Herdr there is nothing to publish to,
 * so only a Herdr session, where it should have worked, shows it to the user.
 */
function reportBindingNotes(context: ExtensionContext, notes: readonly string[]): void {
  if (!notes.length) return;
  const text = `Task binding: ${notes.join(" ")}`;
  if (context.hasUI && process.env.HC_TERMINAL_ID?.trim()) context.ui.notify(text, "warning");
  logDiagnostic(text);
}

/**
 * Binds a session to a task. The binding lives in the session as an entry, so it follows
 * reloads, resumes, forks and `/tree` moves. After each compaction the task's card, State and
 * latest milestones are read again from the project's providers and sent into the context.
 * The binding is independent of any goal of the session.
 */
export function registerTaskBinding(pi: ExtensionAPI, state: TaskState): void {
  let bound: string | undefined;
  let runActive = false;
  const summary = new TaskSummary(state);
  state.onSummaryChange((identifier) => summary.changed(identifier));
  const registerSummaryCommand = (): void =>
    pi.registerCommand(SUMMARY_COMMAND, {
      description: "Internal: control the RPC task panel",
      handler: async (args, context) => {
        if (context.mode !== "rpc" || args.length > 256) return;
        try {
          const input: unknown = JSON.parse(args);
          if (
            input &&
            typeof input === "object" &&
            "action" in input &&
            typeof input.action === "string" &&
            "sessionId" in input &&
            typeof input.sessionId === "string" &&
            "incarnation" in input &&
            typeof input.incarnation === "number" &&
            Number.isSafeInteger(input.incarnation)
          )
            summary.command(
              input.action,
              input.sessionId,
              input.incarnation,
              "requestId" in input && typeof input.requestId === "string"
                ? input.requestId
                : undefined,
            );
        } catch {
          /* Invalid control messages are ignored. */
        }
      },
    });
  // While the bound task is open, the session reports it as pending work: Herdr cannot see tasks.
  const pending = new BoundTaskPending((identifier, cwd) => state.findCard({ cwd }, identifier));
  let stopPublishing: (() => void) | undefined;

  const refreshWithDeadline = async (): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        pending.refresh(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, REFRESH_DEADLINE_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const restore = (_event: unknown, context: ExtensionContext): void => {
    stopPublishing ??= publishBoundTask(pi, pending, () => {
      // A new session can have a path and in-memory entries before Pi writes the file.
      const file = context.sessionManager.getSessionFile();
      return file !== undefined && existsSync(file);
    });
    const restored = restoreBindingEntry(context.sessionManager.getBranch());
    bound = restored?.task;
    summary.bind(context, bound);
    pending.bind(
      bound,
      context.cwd,
      restored?.boundAt === undefined ? {} : { startedAt: restored.boundAt },
    );
    runActive = false;
    void pending.refresh();
  };
  pi.on("session_start", async (event, context) => {
    if (context.mode === "rpc") registerSummaryCommand();
    restore(event, context);
    if (bound || process.env.HC_TERMINAL_ID?.trim()) {
      const notes = await publishBinding(
        pi,
        state,
        { cwd: context.cwd },
        context.sessionManager.getSessionId(),
        bound,
      );
      reportBindingNotes(context, notes);
    }
  });
  pi.on("session_tree", async (event, context) => {
    restore(event, context);
    const notes = await publishBinding(
      pi,
      state,
      { cwd: context.cwd },
      context.sessionManager.getSessionId(),
      bound,
    );
    reportBindingNotes(context, notes);
  });
  pi.on("session_shutdown", () => {
    stopPublishing?.();
    stopPublishing = undefined;
    pending.bind(undefined, "");
    summary.stop();
  });
  pi.on("agent_start", () => {
    runActive = true;
  });
  pi.on("agent_end", () => {
    runActive = false;
  });
  // The task's status may have changed during the run, so read it before Herdr sees the session
  // settle. A slow provider must not hold the session back: the snapshot keeps the last status.
  pi.on("agent_before_settle", refreshWithDeadline);

  pi.registerTool({
    name: "bind_task",
    label: "Bind task",
    description:
      "Use bind_task to bind the current session to a task, so its card, State and latest milestones return to your context after every compaction. Also shows or clears the binding.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("bind"), Type.Literal("show"), Type.Literal("clear")], {
        description:
          "bind: bind the session to `task`, replacing any binding. show: report the current binding. clear: remove the binding.",
      }),
      task: Type.Optional(
        Type.String({
          description: "The task identifier to bind, such as LPT-12 or AGENT-3. Required for bind.",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, context) {
      if (params.action === "show") {
        const text = bound
          ? `Session bound to ${bound}. Its context returns after every compaction.`
          : "No task is bound to this session.";
        return { content: [{ type: "text", text }], details: { task: bound ?? null } };
      }
      if (params.action === "clear") {
        if (bound) pi.appendEntry(BINDING_ENTRY, { task: null });
        const text = bound ? `Cleared the binding to ${bound}.` : "No task was bound.";
        bound = undefined;
        summary.bind(context, undefined);
        pending.bind(undefined, context.cwd);
        const notes = await publishBinding(
          pi,
          state,
          { cwd: context.cwd },
          context.sessionManager.getSessionId(),
        );
        return {
          content: [{ type: "text", text: [text, ...notes].join(" ") }],
          details: { task: null },
        };
      }
      let identifier: string;
      try {
        identifier = normalizeTaskId(params.task ?? "");
      } catch {
        throw new Error(
          `Pass the task identifier in \`task\`, such as LPT-12 (got ${JSON.stringify(params.task ?? "")}).`,
        );
      }
      // The card, when the project's config serves one, proves the identifier exists.
      let card = "";
      let note = "";
      let observed: Known = { kind: "unknown" };
      try {
        const task = await state.findCard({ cwd: context.cwd }, identifier);
        if (task) {
          card = `: ${task.title} [${task.status}]`;
          observed = statusOf(task);
        } else {
          observed = { kind: "no-provider" };
          note =
            " The project's task provider serves no card here, so the identifier is unchecked.";
        }
      } catch (error) {
        if (error instanceof AgentDataError && error.code === "AGENT_DATA_TASK_NOT_FOUND")
          throw new Error(
            `${identifier} does not exist in the project's task provider; nothing was bound.`,
            { cause: error },
          );
        note = ` The task could not be checked (${failureCode(error, issueSource(identifier))}).`;
      }
      pi.appendEntry(BINDING_ENTRY, { task: identifier });
      bound = identifier;
      summary.bind(context, identifier);
      pending.bind(identifier, context.cwd, { observed });
      const notes = await publishBinding(
        pi,
        state,
        { cwd: context.cwd },
        context.sessionManager.getSessionId(),
        identifier,
      );
      if (notes.length) note += ` ${notes.join(" ")}`;
      return {
        content: [{ type: "text", text: boundText(identifier, card, note) }],
        details: { task: identifier },
      };
    },
  });

  pi.on("session_compact", async (event, context) => {
    const identifier = bound;
    if (!identifier) return;
    let text: string;
    try {
      text = formatBoundContext(await state.boundContext({ cwd: context.cwd }, identifier));
    } catch (error) {
      text = failedContextText(identifier, failureCode(error, issueSource(identifier)));
    }
    // Mid-run, and for a retry that follows at once, the message joins the next request. After a
    // run ended it waits for the next prompt; an idle session just stores it.
    const waits = !runActive && !event.willRetry && !context.isIdle();
    pi.sendMessage(
      { customType: CONTEXT_MESSAGE, content: text, display: true, details: { task: identifier } },
      waits ? { deliverAs: "nextTurn" } : {},
    );
  });
}
