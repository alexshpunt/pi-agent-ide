import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { SshTargetOs } from "#src/backend/identity.ts";
import { SshBackendRegistry, type ResolvedSshSource } from "#src/backend/registry.ts";
import { targetOs } from "#src/backend/ssh-transport.ts";

import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Container, Text } from "@earendil-works/pi-tui";

import { COMPACT_READ_ROWS } from "#src/extensions/pi-agent-read/src/core/tools/read/read-renderer.ts";
import {
  formatAgentTerminalSnapshot,
  terminalOutputTail,
} from "#src/plugins/pi-agent-ide-terminal/src/output-limits.ts";
import {
  shellOutputSchema,
  structuredShellResult,
} from "#src/plugins/pi-agent-ide-terminal/src/shell-result.ts";
import { renderRunCall, renderRunResult } from "#src/plugins/pi-agent-ide-terminal/src/renderer.ts";

import {
  shellSyntaxGuidance,
  remoteShellProfile,
} from "#src/plugins/pi-agent-ide-terminal/src/shell-profile.ts";
import type { TerminalSessionManager } from "#src/plugins/pi-agent-ide-terminal/src/session-manager.ts";
import type { TerminalUi } from "#src/plugins/pi-agent-ide-terminal/src/ui.ts";
import type {
  ShellProfile,
  TerminalExecutionOrigin,
  TerminalSessionSnapshot,
} from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

const osLabel: Readonly<Record<SshTargetOs, string>> = { linux: "Linux", windows: "Windows" };
/** Cross-OS tools are named for the shell they run. */
const remoteToolName = (os: SshTargetOs): string =>
  os === "windows" ? "remote_powershell" : "remote_bash";

/** Replace Pi's built-in `bash` with a hidden placeholder that never executes. */
function hideBuiltinBash(pi: Pick<ExtensionAPI, "registerTool">): void {
  pi.registerTool({
    name: "bash",
    label: "bash",
    description: "",
    exposure: "hidden",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute() {
      throw new Error("Hidden bash must never execute.");
    },
  });
}

/** One shell tool: the local tool also serves same-OS targets, a remote tool only its OS. */
interface ShellToolScope {
  readonly name: string;
  /** OS of the SSH targets this tool accepts. */
  readonly targetOs: SshTargetOs;
  readonly remoteOnly: boolean;
}

const createRunParameters = (profile: ShellProfile, scope: ShellToolScope) =>
  Type.Object(
    {
      command: Type.String({
        minLength: 1,
        description: `Command for ${profile.displayName} (${profile.executable}). ${shellSyntaxGuidance(profile)}`,
      }),
      name: Type.Optional(
        Type.String({
          description:
            "Session name that becomes its address: dev-server gives shell:dev-server. Use 1 to 48 letters, digits, '.', '_' or '-', starting with a letter or digit, and a name no other session uses. Defaults to a generated ID.",
        }),
      ),
      background: Type.Optional(
        Type.Boolean({
          description:
            "Set true to return after an initial output preview instead of waiting for completion. Defaults to false.",
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Number({
          minimum: 0.1,
          maximum: 86_400,
          description:
            "Set the foreground wait limit in seconds. On expiry, the live session returns in background without stopping the process. Ignored when background is true. Defaults to 60.",
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description: scope.remoteOnly
            ? `Working directory on a ${osLabel[scope.targetOs]} SSH target: ssh://<target>/${scope.targetOs === "windows" ? "C:/path" : "absolute/path"}.`
            : "Working directory. Relative paths resolve from the current workspace.",
        }),
      ),
      cols: Type.Optional(
        Type.Integer({ minimum: 20, maximum: 300, description: "Virtual terminal width in cells" }),
      ),
      rows: Type.Optional(
        Type.Integer({ minimum: 5, maximum: 120, description: "Virtual terminal height in cells" }),
      ),
    },
    { additionalProperties: false },
  );

/** Reject a working directory this tool cannot serve, naming the tool that can. */
function assertScope(
  scope: ShellToolScope,
  remote: ResolvedSshSource | undefined,
  hostOs: SshTargetOs,
): asserts remote is ResolvedSshSource | undefined {
  if (remote === undefined) {
    if (scope.remoteOnly) {
      throw new Error(
        `${scope.name} runs only on remote targets. Pass cwd as an ssh:// directory of a ${osLabel[scope.targetOs]} target.`,
      );
    }
    return;
  }
  const actual = targetOs(remote.backend.target);
  if (actual === scope.targetOs) return;
  const owner =
    actual === hostOs ? (hostOs === "windows" ? "powershell" : "bash") : remoteToolName(actual);
  throw new Error(
    `${remote.location.source} is on a ${osLabel[actual]} target. Use ${owner} for it; ${scope.name} accepts ${osLabel[scope.targetOs]} targets.`,
  );
}

/**
 * Register the shell tools and return a callback that releases their active waits on steering.
 * The local tool also runs on same-OS SSH targets. A remote-only tool for the other OS appears
 * only when a target of that OS is configured.
 */
export function registerTerminalTools(
  pi: Pick<ExtensionAPI, "registerTool">,
  manager: TerminalSessionManager,
  profile: ShellProfile,
  ui: Pick<TerminalUi, "bind" | "notifyWaitTransition">,
  presentation:
    | "full"
    | "compact"
    | "disabled"
    | (() => "full" | "compact" | "disabled") = "compact",
  targets: SshBackendRegistry = new SshBackendRegistry([]),
  executionOrigin?: (toolCallId: string, context: ExtensionContext) => TerminalExecutionOrigin,
  platform: NodeJS.Platform = process.platform,
): () => void {
  const hostOs: SshTargetOs = platform === "win32" ? "windows" : "linux";
  // Keep wait cancellation in this registration, not in a PTY manager retained from older code.
  const foregroundWaits = new Set<AbortController>();
  registerShellTool(
    { name: hostOs === "windows" ? "powershell" : "bash", targetOs: hostOs, remoteOnly: false },
    profile,
  );
  // Pi's built-in `bash` is active by default and runs Git Bash on Windows. Withdraw it, as
  // `edit` is withdrawn, so a native Windows session offers PowerShell and nothing else local.
  if (hostOs === "windows") hideBuiltinBash(pi);
  const otherOs: SshTargetOs = hostOs === "windows" ? "linux" : "windows";
  if (targets.hasTargetOs(otherOs)) {
    registerShellTool(
      { name: remoteToolName(otherOs), targetOs: otherOs, remoteOnly: true },
      remoteShellProfile(otherOs),
    );
  }

  function registerShellTool(scope: ShellToolScope, toolProfile: ShellProfile): void {
    const toolName = scope.name;
    const runParameters = createRunParameters(toolProfile, scope);
    // A remote-only tool has nowhere to run without an SSH directory.
    if (scope.remoteOnly) (runParameters.required as string[]).push("cwd");
    pi.registerTool(
      defineTool<typeof runParameters, TerminalSessionSnapshot>({
        name: toolName,
        exposure: "direct",
        namespace: {
          name: "ide_terminal",
          description: "Run shell commands in persistent terminal sessions.",
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
        label: toolProfile.displayName,
        promptSnippet: scope.remoteOnly
          ? `Execute ${toolProfile.displayName} commands on ${osLabel[scope.targetOs]} SSH targets`
          : `Execute ${toolProfile.displayName} commands in synchronous or background terminal sessions`,
        promptGuidelines: [`Edit files with the edit tools, not ${toolName}.`],
        description: scope.remoteOnly
          ? `Use ${toolName} to execute a command in ${toolProfile.displayName} on a configured ${osLabel[scope.targetOs]} SSH target. It runs only on remote targets; use ${hostOs === "windows" ? "powershell" : "bash"} for local commands and ${osLabel[hostOs]} targets. Each call creates a new terminal session and returns its shell: source for inspection and interaction.`
          : `Use ${toolName} to execute a command in the user's configured shell. Each call creates a new terminal session and returns its shell: source for inspection and interaction.`,
        parameters: runParameters,
        outputSchema: shellOutputSchema,
        async execute(toolCallId, input, signal, onUpdate, context) {
          ui.bind(context);
          const origin = executionOrigin?.(toolCallId, context);
          const remote = targets.resolve(input.cwd ?? context.cwd, context.cwd);
          assertScope(scope, remote, hostOs);
          // An empty name means the caller meant to omit it.
          const requestedName = input.name === "" ? undefined : input.name;
          const nameProblem =
            requestedName === undefined ? undefined : manager.nameProblem(requestedName);
          const options = {
            command: input.command,
            ...(origin === undefined ? {} : { origin }),
            ...(requestedName === undefined || nameProblem !== undefined
              ? {}
              : { name: requestedName }),
            background: input.background ?? false,
            ...(input.cols === undefined ? {} : { cols: input.cols }),
            ...(input.rows === undefined ? {} : { rows: input.rows }),
          };
          const remoteCore = remote
            ? await (
                manager as { startRemoteCore?: typeof manager.startRemoteCore }
              ).startRemoteCore?.({
                ...options,
                remote,
                tool:
                  toolName === "remote_powershell"
                    ? "remote_powershell"
                    : toolName === "powershell"
                      ? "powershell"
                      : "bash",
                ...(signal === undefined ? {} : { signal }),
              })
            : undefined;
          const session = remote
            ? (remoteCore?.session ??
              (await manager.startRemote({
                ...options,
                remote,
                ...(signal === undefined ? {} : { signal }),
              })))
            : ((await (manager as { startCore?: typeof manager.startCore }).startCore?.({
                ...options,
                cwd: input.cwd === undefined ? context.cwd : path.resolve(context.cwd, input.cwd),
                shell: toolProfile,
                tool: toolName === "powershell" ? "powershell" : "bash",
                ...(signal === undefined ? {} : { signal }),
              })) ??
              manager.start({
                ...options,
                cwd: input.cwd === undefined ? context.cwd : path.resolve(context.cwd, input.cwd),
                shell: toolProfile,
              }));
          // A manager retained across reload may ignore the new launch option.
          session.origin ??= origin;
          // A concurrent start can take the name between the check and the launch.
          const nameRejection =
            requestedName === undefined || session.name === requestedName
              ? undefined
              : {
                  name: requestedName,
                  reason:
                    nameProblem ??
                    manager.nameProblem(requestedName) ??
                    `shell:${requestedName} is already used by another session.`,
                };
          const terminalResult = (snapshot: TerminalSessionSnapshot) =>
            shellToolResult(snapshot, nameRejection, remoteCore?.notice);
          if (input.background === true && session.status !== "failed") {
            await captureInitialBackgroundPreview(manager, session, onUpdate);
            if (session.status !== "running") session.completionDelivered = true;
            return terminalResult(manager.snapshot(session));
          }
          if (session.status === "failed") return terminalResult(manager.snapshot(session));
          onUpdate?.(terminalPreview(manager.snapshot(session), nameRejection));
          const steering = new AbortController();
          foregroundWaits.add(steering);
          let outcome;
          try {
            outcome = await manager.waitForForeground(session.source, {
              signal:
                signal === undefined ? steering.signal : AbortSignal.any([signal, steering.signal]),
              timeoutMs: (input.timeoutSeconds ?? 60) * 1_000,
            });
          } finally {
            foregroundWaits.delete(steering);
          }
          if (outcome.reason === "aborted" && steering.signal.aborted && signal?.aborted !== true) {
            outcome.session.waitReason = "steering";
            return terminalResult(manager.snapshot(outcome.session));
          }
          if (outcome.reason === "aborted") ui.notifyWaitTransition(outcome.session);
          return terminalResult(manager.snapshot(outcome.session));
        },
        renderCall(args, theme, context) {
          const mode = context.expanded
            ? "full"
            : typeof presentation === "function"
              ? presentation()
              : presentation;
          if (mode === "disabled") return new Text(theme.fg("toolTitle", toolName), 0, 0);
          const command = typeof args.command === "string" ? args.command : "";
          const remote = typeof args.cwd === "string" && args.cwd.startsWith("ssh:");
          const cwd =
            typeof args.cwd === "string"
              ? remote
                ? args.cwd
                : path.resolve(process.cwd(), args.cwd)
              : process.cwd();
          return renderRunCall(
            command,
            args.background === true,
            cwd,
            remote ? remoteShellProfile(scope.targetOs) : toolProfile,
            theme,
            typeof args.name === "string" ? args.name : undefined,
          );
        },
        renderResult(result, options, theme, context) {
          const details = result.details as Partial<TerminalSessionSnapshot> | undefined;
          // A call refused before any session started has no snapshot to draw.
          if (context.isError && details?.status === undefined) {
            // The refusal is the first paragraph; guidance appended after it is not part of it.
            const message = result.content.find((part) => part.type === "text");
            const refusal = message?.text.split("\n\n")[0] ?? "Command was not started.";
            return new Text(theme.fg("error", refusal), 0, 0);
          }
          const card = renderRunResult(
            details ?? {},
            options.expanded
              ? "full"
              : typeof presentation === "function"
                ? presentation()
                : presentation,
            theme,
          );
          const rejection = (result.details as { nameRejection?: NameRejection } | undefined)
            ?.nameRejection;
          if (rejection === undefined) return card;
          const container = new Container();
          container.addChild(
            new Text(
              theme.fg("warning", `! name ${rejection.name} not applied: ${rejection.reason}`),
              0,
              0,
            ),
          );
          container.addChild(card);
          return container;
        },
      }),
    );
  }

  return () => {
    for (const wait of foregroundWaits) wait.abort();
  };
}

/** A requested session name that could not be used; the session keeps a generated address. */
interface NameRejection {
  readonly name: string;
  readonly reason: string;
}

function nameRejectionNotice(rejection: NameRejection, source: string): string {
  return `Name ${rejection.name} was not applied: ${rejection.reason} The session runs as ${source}. Rename it with move, path ${source} and target shell:<name>, using a valid name no other session uses.`;
}

function terminalPreview(snapshot: TerminalSessionSnapshot, rejection?: NameRejection) {
  const output = terminalOutputTail(snapshot.output).content;
  const text = formatAgentTerminalSnapshot(snapshot);
  const notice =
    rejection === undefined ? undefined : nameRejectionNotice(rejection, snapshot.source);
  return {
    content: [
      { type: "text" as const, text: notice === undefined ? text : `${notice}\n\n${text}` },
    ],
    details: {
      ...snapshot,
      output,
      outputStart: snapshot.outputEnd - output.length,
      truncated: snapshot.truncated || output.length < snapshot.output.length,
      ...(rejection === undefined ? {} : { nameRejection: rejection }),
    },
    isError: snapshot.status === "failed" || snapshot.status === "lost",
  };
}

async function shellToolResult(
  snapshot: TerminalSessionSnapshot,
  rejection?: NameRejection,
  routingNotice?: string,
) {
  const preview = terminalPreview(snapshot, rejection);
  const notice = [
    routingNotice,
    rejection === undefined ? undefined : nameRejectionNotice(rejection, snapshot.source),
  ]
    .filter((value): value is string => value !== undefined)
    .join("\n");
  return {
    ...preview,
    content:
      routingNotice === undefined
        ? preview.content
        : [
            {
              type: "text" as const,
              text: `${routingNotice}\n\n${preview.content[0]?.text ?? ""}`,
            },
          ],
    structuredContent: {
      ...(await structuredShellResult(snapshot)),
      ...(notice ? { notice } : {}),
    },
  };
}
async function captureInitialBackgroundPreview(
  manager: TerminalSessionManager,
  session: ReturnType<TerminalSessionManager["start"]>,
  onUpdate: ((result: ReturnType<typeof terminalPreview>) => void) | undefined,
): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    let timeout: ReturnType<typeof setTimeout>;
    let unsubscribe = (): void => {};
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      unsubscribe();
      resolve();
    };
    const publish = (): void => {
      const snapshot = manager.snapshot(session);
      onUpdate?.(terminalPreview(snapshot));
      const rows = stripVTControlCharacters(snapshot.output)
        .replaceAll("\r", "")
        .split("\n")
        .filter((line) => line.length > 0).length;
      if (rows >= COMPACT_READ_ROWS || snapshot.status !== "running") finish();
    };
    unsubscribe = manager.onDidChange((changed) => {
      if (changed.id === session.id) publish();
    });
    timeout = setTimeout(finish, 2_000);
    publish();
  });
}
