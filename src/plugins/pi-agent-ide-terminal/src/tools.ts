import { existsSync } from "node:fs";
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
import { Text } from "@earendil-works/pi-tui";

import { COMPACT_READ_ROWS } from "#src/extensions/pi-agent-read/src/core/tools/read/read-renderer.ts";
import {
  formatAgentTerminalSnapshot,
  terminalOutputTail,
} from "#src/plugins/pi-agent-ide-terminal/src/output-limits.ts";
import { shellReply, type ShellReply } from "#src/plugins/pi-agent-ide-terminal/src/shell-reply.ts";
import { shellWithInput } from "#src/plugins/pi-agent-ide-terminal/src/stdin.ts";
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
const shellOf = { linux: "bash", windows: "powershell" } as const satisfies Record<
  SshTargetOs,
  string
>;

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

/** One shell tool runs commands on all machines of one OS. */
interface ShellToolScope {
  readonly targetOs: SshTargetOs;
  /** This machine has another OS, so the tool needs an SSH directory. */
  readonly remoteOnly: boolean;
}

const createRunParameters = (profile: ShellProfile, scope: ShellToolScope) =>
  Type.Object(
    {
      command: Type.String({
        minLength: 1,
        description: `Command for ${profile.displayName} (${profile.executable}). ${shellSyntaxGuidance(profile)}`,
      }),
      stdin: Type.Optional(
        Type.String({ description: "Text for the standard input of the command." }),
      ),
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
    },
    { additionalProperties: false },
  );

/** Reject a working directory this tool cannot serve, naming the tool that can. */
function assertScope(scope: ShellToolScope, remote: ResolvedSshSource | undefined): void {
  const name = shellOf[scope.targetOs];
  const example = scope.targetOs === "windows" ? "ssh://machine/C:/path" : "ssh://machine/path";
  if (remote === undefined) {
    if (scope.remoteOnly)
      throw new Error(
        `${name} runs only on a ${osLabel[scope.targetOs]} machine. Give its directory as cwd, such as ${example}.`,
      );
    return;
  }
  const actual = targetOs(remote.backend.target);
  if (actual !== scope.targetOs)
    throw new Error(
      `${remote.location.source} is on a ${osLabel[actual]} machine. Use ${shellOf[actual]} there.`,
    );
}

/**
 * Register the shell tools and return a callback that releases their active waits on steering.
 * `bash` runs on Linux and macOS, `powershell` on Windows. The one of the other OS appears only when
 * a target of that OS is configured.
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
  registerShellTool({ targetOs: hostOs, remoteOnly: false }, profile);
  const otherOs: SshTargetOs = hostOs === "windows" ? "linux" : "windows";
  if (targets.hasTargetOs(otherOs))
    registerShellTool({ targetOs: otherOs, remoteOnly: true }, remoteShellProfile(otherOs));
  // Pi's built-in `bash` is active by default and runs Git Bash on Windows. Withdraw it, as
  // `edit` is withdrawn, so a native Windows session offers PowerShell and nothing else local.
  else if (hostOs === "windows") hideBuiltinBash(pi);

  function registerShellTool(scope: ShellToolScope, toolProfile: ShellProfile): void {
    const toolName = shellOf[scope.targetOs];
    const runParameters = createRunParameters(toolProfile, scope);
    // A remote-only tool has nowhere to run without an SSH directory.
    if (scope.remoteOnly) (runParameters.required as string[]).push("cwd");
    pi.registerTool(
      defineTool<typeof runParameters, Partial<TerminalSessionSnapshot>>({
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
          ? `Run ${toolProfile.displayName} commands on ${osLabel[scope.targetOs]} machines over SSH`
          : `Run ${toolProfile.displayName} commands in terminal sessions`,
        promptGuidelines: [`Edit files with the edit tools, not ${toolName}.`],
        description: shellDescription(scope, toolProfile),
        parameters: runParameters,
        async execute(toolCallId, input, signal, onUpdate, context) {
          try {
            ui.bind(context);
            const origin = executionOrigin?.(toolCallId, context);
            const remote = targets.resolve(input.cwd ?? context.cwd, context.cwd);
            assertScope(scope, remote);
            // An empty name means the caller meant to omit it.
            const requestedName = input.name === "" ? undefined : input.name;
            const nameProblem =
              requestedName === undefined ? undefined : manager.nameProblem(requestedName);
            if (nameProblem !== undefined)
              throw new Error(`Cannot use the name ${requestedName}: ${nameProblem}`);
            const directory = path.resolve(context.cwd, input.cwd ?? "");
            if (!remote && !existsSync(directory)) throw new Error(`No such folder: ${directory}`);
            const shell = remote ? remoteShellProfile(scope.targetOs) : toolProfile;
            const options = {
              command: input.command,
              ...(origin === undefined ? {} : { origin }),
              ...(requestedName === undefined ? {} : { name: requestedName }),
              background: input.background ?? false,
              shell:
                input.stdin === undefined
                  ? shell
                  : await shellWithInput(
                      shell,
                      input.command,
                      input.stdin,
                      remote?.backend.target,
                      signal,
                    ),
            };
            const remoteCore = remote
              ? await (
                  manager as { startRemoteCore?: typeof manager.startRemoteCore }
                ).startRemoteCore?.({
                  ...options,
                  remote,
                  tool: toolName,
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
                  cwd: directory,
                  tool: toolName,
                  ...(signal === undefined ? {} : { signal }),
                })) ??
                manager.start({
                  ...options,
                  cwd: directory,
                }));
            // A manager retained across reload may ignore the new launch option.
            session.origin ??= origin;
            const terminalResult = (snapshot: TerminalSessionSnapshot) =>
              shellToolResult(snapshot, remoteCore?.notice);
            if (input.background === true && session.status !== "failed") {
              await captureInitialBackgroundPreview(manager, session, onUpdate);
              if (session.status !== "running") session.completionDelivered = true;
              return await terminalResult(manager.snapshot(session));
            }
            if (session.status === "failed") return await terminalResult(manager.snapshot(session));
            onUpdate?.(terminalPreview(manager.snapshot(session)));
            const steering = new AbortController();
            foregroundWaits.add(steering);
            let outcome;
            try {
              outcome = await manager.waitForForeground(session.source, {
                signal:
                  signal === undefined
                    ? steering.signal
                    : AbortSignal.any([signal, steering.signal]),
                timeoutMs: (input.timeoutSeconds ?? 60) * 1_000,
              });
            } finally {
              foregroundWaits.delete(steering);
            }
            if (
              outcome.reason === "aborted" &&
              steering.signal.aborted &&
              signal?.aborted !== true
            ) {
              outcome.session.waitReason = "steering";
              return await terminalResult(manager.snapshot(outcome.session));
            }
            if (outcome.reason === "aborted") ui.notifyWaitTransition(outcome.session);
            return await terminalResult(manager.snapshot(outcome.session));
          } catch (error) {
            signal?.throwIfAborted();
            return notStarted(error instanceof Error ? error.message : String(error));
          }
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
          return renderRunResult(
            details ?? {},
            options.expanded
              ? "full"
              : typeof presentation === "function"
                ? presentation()
                : presentation,
            theme,
          );
        },
      }),
    );
  }

  return () => {
    for (const wait of foregroundWaits) wait.abort();
  };
}

/** One sentence for the model and an example that shows the arguments and the result. */
function shellDescription(scope: ShellToolScope, profile: ShellProfile): string {
  const tool = shellOf[scope.targetOs];
  const where = scope.remoteOnly
    ? ` on a ${osLabel[scope.targetOs]} machine; cwd is required`
    : "; cwd can also be a directory on another machine, such as ssh://build/home/me/app";
  const example =
    scope.targetOs === "windows"
      ? `await powershell("Get-Process | Select -First 5", { cwd: "${scope.remoteOnly ? "ssh://machine/" : ""}C:/app" })`
      : 'await bash("rg -n timeout | head -20", { cwd: "src" })';
  return `Global function ${tool}(command, { cwd, stdin, timeoutSeconds, background, name }): runs a command in ${profile.displayName}${where}. Example: const { output, exit_code } = ${example}. The text stdin goes to the command. After timeoutSeconds, 60 by default, or with background: true, the command goes on in the terminal session, and exit_code is missing.`;
}

function terminalPreview(snapshot: TerminalSessionSnapshot) {
  const output = terminalOutputTail(snapshot.output).content;
  return {
    content: [{ type: "text" as const, text: formatAgentTerminalSnapshot(snapshot) }],
    details: {
      ...snapshot,
      output,
      outputStart: snapshot.outputEnd - output.length,
      truncated: snapshot.truncated || output.length < snapshot.output.length,
    },
    isError: snapshot.status === "failed" || snapshot.status === "lost",
  };
}

/** The structured content of a tool that a script function calls. */
function replyContent(reply: ShellReply) {
  return { status: "success", data: { reply }, errors: [] };
}

/** The command has no session: a script throws and a direct call is an error. */
function notStarted(failed: string) {
  return {
    content: [{ type: "text" as const, text: failed }],
    details: {},
    isError: true,
    structuredContent: replyContent({ failed }),
  };
}

async function shellToolResult(snapshot: TerminalSessionSnapshot, routingNotice?: string) {
  const preview = terminalPreview(snapshot);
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
    structuredContent: replyContent(await shellReply(snapshot)),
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
