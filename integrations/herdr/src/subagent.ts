import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { ResourceError } from "pi-agent-ide/api/resource";
import { failure, type RecoveryReceipt } from "./service.ts";
import { oneLine } from "./timeline.ts";
import {
  ASSIGNMENT_MARKER,
  helperPlacement,
  launchedHelperGuidance,
  steerHelperGuidance,
} from "./helper-guidance.ts";
import { namePattern, type ReplicaDetails, type ReplicaWatcher } from "./replicate.ts";

export interface SubagentDetails extends ReplicaDetails {
  kind: "subagent";
  profile: string;
  model?: string;
  folder: string;
  outcome: string;
  /** The sub-agent may ask the user for decisions only the user can make. */
  askUser?: true;
}
/** The startup receipt Herdr returns for a workflow-profile launch. */
interface Receipt {
  outcome?: unknown;
  terminal?: unknown;
  space?: unknown;
  tab?: unknown;
  model?: unknown;
  detail?: unknown;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** True when one folder holds the other, so both agents change the same working tree. */
export function overlaps(a: string, b: string): boolean {
  const inside = (child: string, parent: string) => {
    const relative = path.relative(parent, child);
    // oxlint-disable-next-line repo/no-parent-paths -- checks a relative path without traversing it
    return relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
  };
  const [x, y] = [path.resolve(a), path.resolve(b)];
  return inside(x, y) || inside(y, x);
}

/** Tell the sub-agent who started it and how it works before its assignment. */
export function subagentAssignment(
  name: string,
  task: string,
  sharedFolder: boolean,
  askUser = false,
): string {
  return [
    `You are a sub-agent started with subagent as "${name}" by another agent for work it delegated. That agent receives your timeline each time you stop and answers your messages; it closes you when it checks your finished result, unless your assignment explicitly says to stay open and take new requests.`,
    "",
    "Rules for a sub-agent:",
    "- Complete only the assignment below.",
    ...(askUser
      ? [
          "- Ask the user with ask_user only for a decision that only the user can make, such as accepting a task or choosing between real options. For any other question, end your turn with it; the agent that started you answers with a message.",
        ]
      : [
          "- Do not ask the user. When you need a decision, end your turn with the question; the agent that started you answers with a message.",
        ]),
    ...(sharedFolder
      ? [
          "- You work in the same directory tree as the agent that started you, and it changes other files at the same time. Change only the files your assignment covers, and do not commit or change Git state unless your assignment says so.",
        ]
      : []),
    "- When you finish, stop with a final message: the result, the files you changed, and what is left or failed. Stay open and take new requests only if the assignment explicitly says to do so.",
    "",
    ASSIGNMENT_MARKER,
    task,
  ].join("\n");
}

/** Register the subagent tool; its agents are followed by the same watcher as replicas. */
export function registerSubagent(
  pi: ExtensionAPI,
  watcher: ReplicaWatcher,
  owner: () => string,
): void {
  const headless = process.env.HERDR_HEADLESS === "1";
  pi.registerTool({
    name: "subagent",
    label: "Sub-agent",
    description:
      "Use subagent to delegate one assignment whose result you need to a fresh agent. It opens in the user's Herdr App, in its own space or without a tab under its owner in the sidebar. It starts without your conversation, with the workflow profile you choose. Each time it stops, its timeline arrives here as a message until you close it." +
      (headless ? " Helpers are headless and cannot ask the user." : ""),
    promptSnippet: "Delegate work whose result you need to a fresh agent you follow.",
    promptGuidelines: [
      "Use subagent for work whose result you need, including a whole task with an issue ID, when the worker does not need your context. Use replicate when it does. Use agent only when the user explicitly asks for a separate, independent agent.",
      "Read herdr:profiles before starting a sub-agent, and choose the profile whose description fits the task.",
      "Write the task so that it stands alone: the sub-agent knows nothing of your conversation. Name what to find out or do, where, and the result you expect back.",
      launchedHelperGuidance,
      steerHelperGuidance,
      "Start independent side tracks together and continue your own work. Each time a sub-agent stops, its timeline arrives as a message; a stop that needs nothing from you, such as a wait for its own background work or for the user's answer, arrives without waking you. When nothing significant happened and the sub-agent keeps working, stay silent: end your turn without a message. Do not poll; after finishing your own work, end your turn.",
      "If you are a sub-agent, complete only your assignment. Unless it explicitly says to stay open and take new requests, stop when finished with a final message: the result, the files you changed, and what is left or failed.",
    ],
    parameters: Type.Object(
      {
        name: Type.String({
          pattern: namePattern.source,
          description:
            "A task-specific name in lowercase kebab-case, such as research-gpui-tooltips. It names the sub-agent.",
        }),
        task: Type.String({
          minLength: 1,
          description: "The complete, self-contained task and the result you expect back.",
        }),
        requestId: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "Stable unique launch key, such as an issue ID. After interruption reuse the same key and inputs; never retry an uncertain launch with a new key. Defaults to the session and tool call ID.",
          }),
        ),
        profile: Type.String({
          minLength: 1,
          description:
            "Workflow profile ID from herdr:profiles; it selects the model and thinking level.",
        }),
        folder: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Absolute folder the sub-agent works in. Default: your directory.",
          }),
        ),
        workingDocument: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "Path of the document the sub-agent keeps current; shown in stop, handoff and exit notices.",
          }),
        ),
        machine: Type.Optional(
          Type.String({
            description:
              "Target machine for the new space. Omit for your machine; an empty string selects the App's local machine. Set folder to an absolute path on the target.",
          }),
        ),
        model: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Provider/model override. Omit to use the profile's primary model.",
          }),
        ),
        thinking: Type.Optional(
          Type.Union(
            [
              Type.Literal("off"),
              Type.Literal("minimal"),
              Type.Literal("low"),
              Type.Literal("medium"),
              Type.Literal("high"),
              Type.Literal("xhigh"),
            ],
            { description: "Thinking level override. Omit to use the profile's level." },
          ),
        ),
        fallbackModel: Type.Optional(
          Type.Union([Type.String({ minLength: 1 }), Type.Null()], {
            description:
              "Startup fallback provider/model override. Null disables fallback; omit to use the profile.",
          }),
        ),
        ...(!headless
          ? {
              askUser: Type.Optional(
                Type.Boolean({
                  description:
                    "true lets the sub-agent ask the user with ask_user for decisions only the user can make, such as accepting a task; its other questions still come to you. Default: false.",
                }),
              ),
            }
          : {}),
      },
      { additionalProperties: false },
    ),
    renderCall(args, theme) {
      const profile = typeof args.profile === "string" ? ` · ${oneLine(args.profile)}` : "";
      return new Text(
        `${theme.fg("toolTitle", theme.bold("subagent"))} ${theme.fg("muted", `${oneLine(args.name)}${profile}`)}`,
        0,
        0,
      );
    },
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      if (!namePattern.test(params.name))
        throw failure(
          "HERDR_INVALID_NAME",
          "herdr:",
          "Name the sub-agent in lowercase kebab-case, such as research-gpui-tooltips.",
        );
      if (!params.task.trim())
        throw failure("HERDR_INVALID_TASK", "herdr:", "Describe the sub-agent's task.");
      const workingDocument = params.workingDocument?.trim() || undefined;
      if (workingDocument && /[\r\n]/u.test(workingDocument))
        throw failure("HERDR_INVALID_PATH", "herdr:", "Give a single-line working-document path.");
      const askUser = !headless && params.askUser === true;
      const folder = params.folder ?? ctx.cwd;
      if (!path.isAbsolute(folder) && !/^[A-Za-z]:[\\/]/u.test(folder))
        throw failure(
          "HERDR_INVALID_FOLDER",
          "herdr:",
          "Give the sub-agent an absolute folder, or omit folder to use yours.",
        );
      const guest = overlaps(folder, ctx.cwd);
      const since = Date.now();
      // One call is one launch: a retried call with the same ID reuses its receipt instead of starting a second agent.
      const requestId =
        params.requestId ?? `subagent-${ctx.sessionManager.getSessionId()}-${toolCallId}`;
      let receipt: Receipt;
      const receipts: RecoveryReceipt[] = [];
      const unknownAdvice = `Launch of ${params.name} is unconfirmed. Read herdr: and inspect the space or tab named ${params.name}; if it exists, read its terminal and use tame to follow it. If absent, review any recovery notices and wait for any pending launch to finish: absence alone does not prove it cannot still start. Once you establish that no agent was created, retry with a new requestId; repeating this requestId may return the same unknown receipt.`;
      try {
        receipt = await watcher.service.command<Receipt>(
          "agent.subagent",
          {
            requestId,
            name: params.name,
            folder,
            profile: params.profile,
            askUser,
            ...(guest ? { guest: true } : {}),
            ...(params.machine !== undefined ? { machine: params.machine } : {}),
            ...(params.model !== undefined ? { model: params.model } : {}),
            ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
            ...(params.fallbackModel !== undefined ? { fallbackModel: params.fallbackModel } : {}),
            task: await watcher.service.tagged(
              subagentAssignment(params.name, params.task, guest, askUser),
            ),
          },
          "herdr:",
          toolCallId,
          receipts,
        );
      } catch (error) {
        if (error instanceof ResourceError) {
          if (error.code === "HERDR_OUTCOME_UNKNOWN")
            throw failure("HERDR_OUTCOME_UNKNOWN", "herdr:", unknownAdvice, "unknown");
          throw error;
        }
        const reason = messageOf(error);
        if (/Unsupported Herdr bridge command/iu.test(reason))
          throw failure(
            "HERDR_SUBAGENT_UNSUPPORTED",
            "herdr:",
            "Update Herdr App, then reload Pi to start sub-agents.",
          );
        if (/Unknown workflow profile/u.test(reason))
          throw failure(
            "HERDR_UNKNOWN_PROFILE",
            "herdr:",
            reason.replace(/^agent\.subagent refused: /u, ""),
          );
        if (/^agent\.subagent (refused|needs|is unavailable)/u.test(reason))
          throw failure("HERDR_SUBAGENT_REFUSED", "herdr:", reason);
        // The App may have opened the tab before the reply was lost.
        throw failure("HERDR_SUBAGENT_FAILED", "herdr:", `${reason}. ${unknownAdvice}`, "unknown");
      }
      const outcome = typeof receipt.outcome === "string" ? receipt.outcome : "unknown";
      const detail = typeof receipt.detail === "string" ? `: ${oneLine(receipt.detail)}` : "";
      if (typeof receipt.terminal !== "string" || !receipt.terminal)
        throw failure(
          "HERDR_SUBAGENT_FAILED",
          "herdr:",
          `Herdr did not confirm the launch (${outcome}${detail}). ${unknownAdvice}`,
          "unknown",
        );
      const source = `herdr:${receipt.terminal}`;
      // A failed start leaves its tab for inspection; it is still this agent's to close.
      watcher.service.adopt(receipt.terminal);
      if (outcome === "unknown")
        throw failure(
          "HERDR_OUTCOME_UNKNOWN",
          source,
          `Sub-agent ${params.name} has an unconfirmed startup in ${source}${detail}. Read it and use tame to follow it; do not start a duplicate.`,
          "unknown",
        );
      if (outcome === "model-failed" || outcome === "exited")
        throw failure(
          "HERDR_SUBAGENT_NOT_STARTED",
          source,
          `Sub-agent ${params.name} in ${source} did not start (${outcome}${detail}). Read it for the error and close it with delete.`,
        );
      if (workingDocument)
        await watcher.service.setWorkingDocument(receipt.terminal, workingDocument);
      const details: SubagentDetails = {
        terminal: receipt.terminal,
        name: params.name,
        owner: owner(),
        since,
        kind: "subagent",
        profile: params.profile,
        folder,
        outcome,
        ...(workingDocument && { workingDocument }),
        herdrReceipts: receipts,
        ...(askUser ? { askUser: true as const } : {}),
        ...(typeof receipt.model === "string" ? { model: receipt.model } : {}),
        ...(typeof receipt.space === "string" ? { space: receipt.space } : {}),
        ...(typeof receipt.tab === "string" ? { tab: receipt.tab } : {}),
      };
      watcher.follow(
        {
          terminal: details.terminal,
          name: details.name,
          kind: "subagent",
          since,
          restored: false,
          ...(workingDocument && { workingDocument }),
        },
        ctx.cwd,
      );
      const model = details.model ? ` on ${details.model}` : "";
      const waiting =
        outcome === "started" ? "" : ` Its startup is ${outcome}; you hear when it stops.`;
      const asks = askUser
        ? " It may ask the user for decisions only the user can make; while it waits for the answer, you get a stop notice with status waiting."
        : "";
      return {
        content: [
          {
            type: "text",
            text: `Sub-agent ${params.name} started in ${source}${model} (profile ${params.profile}), ${helperPlacement(details)}, working in ${folder}.${waiting}${asks} Each time it stops, its timeline arrives here as a message. ${steerHelperGuidance} ${launchedHelperGuidance}`,
          },
        ],
        details,
      };
    },
  });
}
