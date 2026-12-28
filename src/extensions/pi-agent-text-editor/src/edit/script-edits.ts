import path from "node:path";

import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";

import { FileMutationResult } from "#src/api/mutation-result.ts";
import { SCRIPT_EDIT_EVENT, type ScriptEditEvent } from "#src/api/script-edit-event.ts";
import { createPostEditScope } from "#src/core/post-edit-scope.ts";
import { withTextEditOrigin } from "#src/core/text-edit-origin.ts";
import type { TextEditorCore } from "#src/core/text-editor-core.ts";
import { finalTextOf, resultOf, type SaveOutcome } from "./save-files.ts";
import { savedReport } from "./saved-report.ts";

/** One file that a call saved. Later calls of the script can save it again. */
interface SavedFileOfCall {
  readonly callId: string;
  result: FileMutationResult;
}

interface RunningCall {
  readonly outcome: Promise<SaveOutcome>;
  readonly interruption: AbortController;
}

interface RunningScript {
  readonly cwd: string;
  readonly saved: SavedFileOfCall[];
  /** The paths, as the script wrote them, whose text a call left as it was. */
  readonly unchanged: Set<string>;
  readonly postEdits: ReturnType<typeof createPostEditScope>;
  /** Calls that still run. The end of an interrupted script stops them. */
  readonly running: Map<string, RunningCall>;
}

/** What one `edit` call did, for the script and for the person. */
export type CallOutcome =
  | { readonly saved: readonly FileMutationResult[] }
  | { readonly failed: string };

/**
 * Each edit of a script writes at once. The formatter, the checks and the report for the agent
 * wait for the end of the script, so they run once and see only the final texts.
 */
export class ScriptEdits {
  private readonly core: TextEditorCore;
  private readonly pi: ExtensionAPI;
  private readonly scripts = new Map<string, RunningScript>();
  private readonly scriptOfCall = new Map<string, string>();

  constructor(pi: ExtensionAPI, core: TextEditorCore) {
    this.pi = pi;
    this.core = core;
    pi.on("tool_call", ({ toolName, toolCallId, parentToolCallId }, { cwd }) => {
      if (parentToolCallId !== undefined) this.scriptOfCall.set(toolCallId, parentToolCallId);
      else if (toolName === "codemode")
        this.scripts.set(toolCallId, {
          cwd,
          saved: [],
          unchanged: new Set(),
          postEdits: createPostEditScope(cwd),
          running: new Map(),
        });
    });
    pi.on("tool_result", (event) => {
      this.scriptOfCall.delete(event.toolCallId);
      const script = this.scripts.get(event.toolCallId);
      return script && this.finish(event, script);
    });
    const clear = () => {
      for (const script of this.scripts.values()) interrupt(script);
      this.scripts.clear();
      this.scriptOfCall.clear();
    };
    pi.on("agent_end", clear);
    pi.on("session_shutdown", clear);
  }

  /** Remembers files that a call left as they were. The agent may have expected a change. */
  noteUnchanged(callId: string, paths: readonly string[]): void {
    const script = this.scripts.get(this.scriptOfCall.get(callId) ?? "");
    for (const path of paths) script?.unchanged.add(path);
  }

  /** Runs one save. Outside of a script, the formatter and the checks run at once. */
  async run(
    callId: string,
    signal: AbortSignal | undefined,
    save: (signal: AbortSignal | undefined) => Promise<SaveOutcome>,
  ): Promise<CallOutcome> {
    const script = this.scripts.get(this.scriptOfCall.get(callId) ?? "");
    if (script === undefined) {
      const outcome = await withTextEditOrigin(this.core, callId, () => save(signal));
      return "failed" in outcome ? outcome : { saved: outcome.saved.map(resultOf) };
    }
    const { postEdits, running } = script;
    // Its own signal: the work after an earlier, finished edit still runs when a script fails.
    const interruption = new AbortController();
    const signals = signal ? [signal, interruption.signal] : [interruption.signal];
    const saving = withTextEditOrigin(this.core, callId, () =>
      postEdits.run(() => save(AbortSignal.any(signals))),
    );
    running.set(callId, { outcome: saving, interruption });
    let outcome: SaveOutcome;
    try {
      outcome = await saving;
    } finally {
      running.delete(callId);
    }
    if ("failed" in outcome) return outcome;
    const saved = outcome.saved.map(resultOf);
    script.saved.push(...saved.map((result) => ({ callId, result })));
    return { saved };
  }

  private async finish(event: ToolResultEvent, script: RunningScript) {
    const problems = await settleRunning(script, event.isError);
    this.scripts.delete(event.toolCallId);
    problems.push(...(await this.finishPostEdits(script)));
    this.publish(event.toolCallId, script);

    // Addresses such as `task://` have no line on disk that the agent could need.
    const files = script.saved.map(({ result }) => result).filter(isFile);
    const report = [savedReport(files, script.cwd), ...unchangedLines(script), ...problems].filter(
      (line) => line !== "",
    );
    if (report.length === 0) return undefined;
    return {
      content: [...event.content, { type: "text" as const, text: report.join("\n") }],
      details: event.details,
      ...(event.structuredContent !== undefined && {
        structuredContent: event.structuredContent,
      }),
      isError: event.isError,
    };
  }

  /** Runs the formatter and the checks once for each file. Returns what failed. */
  private async finishPostEdits({ cwd, postEdits, saved }: RunningScript): Promise<string[]> {
    const problems: string[] = [];
    const sources = postEdits.sources();
    if (sources.length === 0) return problems;
    try {
      await this.core.whenFilesAreFree(sources, cwd, () =>
        postEdits.finish(
          (resource) => {
            const last = saved.findLast(({ result }) => result.path === resource.after.source);
            if (last === undefined) return;
            last.result = new FileMutationResult({ ...last.result.data, ...finalTextOf(resource) });
          },
          (source, error) => {
            problems.push(
              `${source}: the edit is saved, but the work after it failed: ${messageOf(error)}`,
            );
          },
        ),
      );
    } catch (error) {
      if (problems.length === 0) problems.push(messageOf(error));
    }
    return problems;
  }

  private publish(parentToolCallId: string, { cwd, saved }: RunningScript): void {
    for (const toolCallId of new Set(saved.map(({ callId }) => callId))) {
      const results = saved.flatMap(({ callId, result }) =>
        callId === toolCallId ? [result] : [],
      );
      this.pi.events.emit(SCRIPT_EDIT_EVENT, {
        parentToolCallId,
        toolCallId,
        result: {
          content: [{ type: "text", text: savedReport(results, cwd) }],
          details: { results, effect: "applied" },
        },
      } satisfies ScriptEditEvent);
    }
  }
}

function interrupt({ running }: RunningScript): void {
  for (const { interruption } of running.values()) interruption.abort();
}

/** The script ended before these calls, so only this report can tell how they ended. */
async function settleRunning(script: RunningScript, interrupted: boolean): Promise<string[]> {
  if (interrupted) interrupt(script);
  const calls = [...script.running.values()];
  const outcomes = await Promise.allSettled(calls.map(({ outcome }) => outcome));
  return outcomes.flatMap((outcome, index) => {
    if (outcome.status === "rejected")
      return calls[index]?.interruption.signal.reason === outcome.reason
        ? []
        : [`edit: ${messageOf(outcome.reason)}`];
    return "failed" in outcome.value ? [`edit: ${outcome.value.failed}`] : [];
  });
}

function unchangedLines({ cwd, saved, unchanged }: RunningScript): string[] {
  const savedPaths = new Set(saved.map(({ result }) => result.path));
  return [...unchanged]
    .filter((file) => !savedPaths.has(file) && !savedPaths.has(path.resolve(cwd, file)))
    .map((file) => `${file}: nothing changed`);
}

function isFile({ path = "" }: FileMutationResult): boolean {
  return path.startsWith("ssh://") || !/^[a-z][a-z\d+.-]+:\/\//iu.test(path);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
