import { readFile } from "node:fs/promises";
import { withTextEditOrigin } from "./text-edit-origin.ts";
import { TextAnchorResourceResolutionError } from "./text-anchor-registry.ts";
import { localSnapshotSource } from "./native-snapshot-source.ts";
import path from "node:path";
import { requiredValue } from "pi-agent-invariant";
import { fileURLToPath } from "node:url";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AnyTextMutationToolRegistration } from "#src/api/mutation-tool.ts";
import { getLastResolvedResource } from "#src/api/last-resolved-resource.ts";
import { isMutationAnchorValue } from "#src/api/mutation-tool.ts";
import type { FileMutationBatchResult, FileMutationResult } from "#src/api/mutation-result.ts";
import type { TextBatchEntry } from "./text-edit-batch.ts";
import type { TextEditCompletion } from "#src/api/edit-completion.ts";
import type { TextEditorCore, TextResourceEditRequest } from "./text-editor-core.ts";
import {
  BatchExecutionJournal,
  type BatchCallExecutionEntry,
} from "./text-edit-batch-execution.ts";
import {
  executeRegisteredTextBatch,
  planRegisteredTextBatch,
  type PlannedTextBatch,
} from "./text-edit-batch-registrar.ts";
import {
  allMatchesRetry,
  buildFailedTextMutationResult,
  captureScriptMutation,
  implicitSourceAnchor,
  mutationSources,
} from "./text-mutation.ts";
import { isWholeFileInvocation } from "./file-operation-tools.ts";
import { isResultInput } from "./result-transfer.ts";
import { resolveResultScope } from "./result-scope.ts";
import { FileMutationAgentResult } from "./mutation-result/file-mutation-agent-result.ts";
import { savedLine, type SavedFile } from "./mutation-result/saved-lines.ts";
import { writeProblemNotices } from "./write-agent-result.ts";
import {
  EDIT_EXECUTION_TIMEOUT_MS,
  EDIT_WAIT_TIMEOUT_MS,
  ResourceScheduler,
  ResourceError,
  ToolDeadlineError,
  resourceAccesses,
  connectResultTargets,
  resultError,
  runWithinToolDeadline,
  type ResultTargetStore,
  type StructuredResult,
} from "pi-agent-resource";
import { createPostEditScope } from "./post-edit-scope.ts";
import {
  committedMutationTargets,
  isAlreadyDoneMutation,
  unchangedSources,
} from "./mutation-result-targets.ts";
import { ALREADY_DONE_TEXT, alreadyDoneToolResult } from "./already-done.ts";
import { FileMutationResult as MutationPresentation } from "./mutation-result/file-mutation-result.ts";
import { isFormattingContribution, isDiffStatusContribution } from "#src/api/post-edit.ts";
import {
  TextMutationAnchorAggregateError,
  TextMutationAnchorResolutionError,
} from "./text-mutation-anchor-error.ts";
import {
  NATIVE_EDIT_BATCH_EVENT,
  type NativeEditBatchEvent,
} from "#src/api/native-edit-batch-event.ts";
import { mutationOutcome, type MutationData, type BatchMutationData } from "./structured-result.ts";

/** Read-only selections stay tool boundaries; preflight must not verify or retire them. */
function isReadOnlyResult(store: ResultTargetStore, value: string, cwd: string): boolean {
  if (!value.startsWith("RESULT#")) return false;
  try {
    store.resolve(value, cwd, { forScope: true });
    return false;
  } catch (error) {
    // Other failures still go through the ordinary resolver and its error handling.
    return error instanceof ResourceError && error.code === "NO_EDITABLE_TEXT";
  }
}
/** A confirmed whole-file write can finish formatting after its child tool has returned. */
function appliedFileAction(
  result: AgentToolResult<FileMutationBatchResult>,
): Record<string, unknown> | undefined {
  const action = result.details.metadata?.semanticAction;
  if (
    action === null ||
    typeof action !== "object" ||
    !("effect" in action) ||
    action.effect !== "applied"
  )
    return undefined;
  return action;
}

interface PendingBatch {
  readonly entries: TextBatchEntry[];
  readonly snapshots: Map<string, string>;
  readonly existence: Map<string, boolean>;
  readonly requests: Map<string, TextResourceEditRequest>;
  plan: PlannedTextBatch;
}

interface BatchSummary {
  readonly calls: readonly { readonly id: string; readonly state: string }[];
  readonly applied: boolean;
}

interface ScriptBatch {
  readonly reports: StructuredResult<BatchMutationData>[];
  readonly id: string;
  readonly context: ExtensionContext;
  readonly summaries: BatchSummary[];
  readonly results: FileMutationResult[];
  readonly completedWrites: Set<FileMutationResult>;
  readonly presentations: NativeEditBatchEvent[];
  readonly errors: string[];
  readonly cancellation: AbortController;
  readonly targets: Map<string, string>;
  readonly postEdits: ReturnType<typeof createPostEditScope>;
  tail: Promise<void>;
  readonly scheduler: ResourceScheduler;
  readonly callOrder: Map<string, number>;
  /** One-based position of every child tool call, as the script made them. */
  readonly ordinals: Map<string, number>;
  readonly unfinishedCalls: Map<string, string>;
  pending: PendingBatch;
  closed: boolean;
}

function completedWriteNotices(result: FileMutationResult): string[] {
  return writeProblemNotices([result]).map((notice) => `${result.path ?? "Write"}: ${notice}`);
}
/** A result of the `edit` or `write` function of a script. Older tools still show the new text. */
function isScriptEdit(result: FileMutationResult): boolean {
  const operations = result.data.operations ?? [];
  return (
    result.ok && operations.length > 0 && operations.every(({ operation }) => operation === "edit")
  );
}

/** One line for each file, from its text before the first edit of the script to the last one. */
function savedLines(results: readonly FileMutationResult[], cwd: string): string[] {
  const files = new Map<string, SavedFile>();
  for (const { data, createdFiles } of results) {
    const source = data.path;
    if (source === undefined || data.afterContent === undefined) continue;
    const before =
      createdFiles.length > 0
        ? null
        : (data.snapshot?.content ?? data.beforeContentMap?.[source] ?? null);
    const inside = source.startsWith(`${cwd}${path.sep}`);
    files.set(source, {
      path: inside ? path.relative(cwd, source) : source,
      before: files.has(source) ? (files.get(source)?.before ?? null) : before,
      after: data.afterContent,
    });
  }
  return [...files.values()].map(savedLine);
}

function replaceScriptResult(
  script: ScriptBatch,
  previous: FileMutationResult,
  updated: FileMutationResult,
): void {
  const index = script.results.indexOf(previous);
  if (index >= 0) script.results[index] = updated;
  if (script.completedWrites.delete(previous)) script.completedWrites.add(updated);
  for (const [slot, presentation] of script.presentations.entries()) {
    const results = presentation.result.details.results;
    if (!results?.includes(previous)) continue;
    script.presentations[slot] = {
      ...presentation,
      result: {
        ...presentation.result,
        details: {
          ...presentation.result.details,
          results: results.map((result) => (result === previous ? updated : result)),
        },
      },
    };
  }
}
function mergedFiles(files: MutationData["files"]): MutationData["files"] {
  const merged = new Map<string, MutationData["files"][number]>();
  for (const file of files) {
    const previous = merged.get(file.source);
    const effect =
      previous?.effect === "unknown" || file.effect === "unknown"
        ? "unknown"
        : previous?.effect === "applied" || file.effect === "applied"
          ? "applied"
          : file.effect;
    merged.set(file.source, { ...file, effect });
  }
  return [...merged.values()];
}

function receiptEffect(files: MutationData["files"]): MutationData["effect"] {
  return files.some((file) => file.effect === "unknown")
    ? "unknown"
    : files.some((file) => file.effect === "applied")
      ? "applied"
      : "not-applied";
}

function receiptStatus(errors: readonly unknown[], operations: BatchMutationData["operations"]) {
  return errors.length === 0
    ? ("success" as const)
    : operations.some(
          (operation) => operation.effect === "applied" && operation.errors.length === 0,
        ) &&
        operations.some(
          (operation) => operation.errors.length > 0 || operation.effect !== "applied",
        )
      ? ("partial" as const)
      : ("error" as const);
}

/** One line naming each anchor that failed, or the first line of another error. */
function failureReason(error: unknown): string {
  const anchors =
    error instanceof TextMutationAnchorAggregateError
      ? error.failures
      : error instanceof TextMutationAnchorResolutionError
        ? [error]
        : [];
  if (anchors.length > 0)
    return anchors
      .map((failure) => {
        const [first = ""] = failure.anchor.split("\n");
        const shown =
          first.length > 60 || first !== failure.anchor ? `${first.slice(0, 60)}…` : first;
        return `${failure.field} ${JSON.stringify(shown)}: ${failure.resolution.message}`;
      })
      .join("; ");
  const message = resultError(error).message;
  return (
    message
      .split("\n")
      .find((line) => line.trim().length > 0)
      ?.trim() ?? ""
  );
}

/** Say which calls of a failed commit wrote nothing, so the agent redoes only those. */
function failedBatchSummary(
  calls: readonly BatchCallExecutionEntry[],
  entries: readonly TextBatchEntry[],
  ordinals: ReadonlyMap<string, number>,
): string {
  const written = calls.filter(
    (call) => call.state === "completed" || call.state === "failed-applied",
  ).length;
  const unknown = calls.some((call) => call.state === "failed-unknown" || call.state === "running");
  const header = unknown
    ? "Editor batch failed with unknown file effects. Read the affected files before retrying."
    : written === 0
      ? "Editor batch not applied: no file was changed."
      : `Editor batch partly applied: ${written} of ${calls.length} calls written. Redo only the calls below.`;
  const lines = calls
    .filter((call) => call.state !== "completed")
    .map((call) => {
      const operation = entries.find((entry) => entry.callId === call.callId)?.op ?? "edit";
      const outcome =
        call.state === "failed-applied"
          ? "was applied, but its final processing failed"
          : call.state === "failed-unknown" || call.state === "running"
            ? "has an unknown effect"
            : "was not applied";
      const reason = call.failure === undefined ? "" : failureReason(call.failure.error);
      return `Call ${ordinals.get(call.callId) ?? "?"} (${operation}) ${outcome}${reason ? `: ${reason}` : "."}`;
    });
  return [header, ...lines].join("\n");
}

function assertOpen(script: ScriptBatch): void {
  if (script.closed) throw new Error("Codemode editor batch is closed.");
}
function pendingBatch(): PendingBatch {
  return {
    entries: [],
    snapshots: new Map(),
    existence: new Map(),
    requests: new Map(),
    plan: { changes: new Map(), mutations: [], failures: [] },
  };
}

function isBatchable(
  core: TextEditorCore,
  registration: AnyTextMutationToolRegistration,
  input: Readonly<Record<string, unknown>>,
): boolean {
  if (
    registration.name === "write" ||
    registration.direct?.matches(input) ||
    registration.intent === "restore" ||
    isWholeFileInvocation(registration.wholeFileOperation, input) ||
    core.getSemanticMutationHandler(registration.name, input) ||
    core.hasMatchingPreEditHandler(registration.name, input)
  )
    return false;
  const fields = [
    registration.source.field,
    ...(registration.source.targets ?? []).map((target) => target.field),
    ...(registration.anchors ?? []).map((anchor) => anchor.field),
  ];
  return (
    fields.every((field) => {
      const value = input[field];
      return (
        typeof value !== "string" ||
        !/^[a-z][a-z\d+.-]+:/iu.test(value) ||
        value.startsWith("file://")
      );
    }) &&
    typeof input[registration.source.field] === "string" &&
    String(input[registration.source.field]).length > 0
  );
}

class NativeTextEditBatchCoordinator {
  private readonly scripts = new Map<string, ScriptBatch>();
  private readonly invocations = new Map<
    string,
    {
      readonly script: ScriptBatch;
      readonly input: Readonly<Record<string, unknown>>;
      readonly implicitAnchors: Readonly<Record<string, string>>;
      readonly scopedSources: Readonly<Record<string, string>>;
    }
  >();
  private readonly scopedInvocations = new Map<string, ScriptBatch>();
  private readonly resultTargets: ResultTargetStore;
  /** Only completed Read/Search results may contribute local snapshot selections. */
  private readonly snapshotResults = new Set<string>();

  constructor(
    private readonly core: TextEditorCore,
    private readonly pi: ExtensionAPI,
  ) {
    this.resultTargets = connectResultTargets(pi);
    pi.on("tool_call", async (event, context) => {
      if (event.toolName === "codemode" && event.parentToolCallId === undefined) {
        this.scripts.set(event.toolCallId, {
          id: event.toolCallId,
          context,
          summaries: [],
          reports: [],
          presentations: [],
          results: [],
          completedWrites: new Set(),
          errors: [],
          cancellation: new AbortController(),
          targets: new Map(),
          postEdits: createPostEditScope(context.cwd),
          tail: Promise.resolve(),
          scheduler: new ResourceScheduler(),
          callOrder: new Map(),
          ordinals: new Map(),
          unfinishedCalls: new Map(),
          pending: pendingBatch(),
          closed: false,
        });
        return;
      }
      const script =
        event.parentToolCallId === undefined ? undefined : this.scripts.get(event.parentToolCallId);
      if (!script) return;
      script.ordinals.set(event.toolCallId, script.ordinals.size + 1);
      const registration = this.core
        .getMutationTools()
        .find((tool) => tool.name === event.toolName);
      const input: Record<string, unknown> = event.input;
      if (registration) {
        this.scopedInvocations.set(event.toolCallId, script);
        const source = input[registration.source.field];
        script.unfinishedCalls.set(
          event.toolCallId,
          typeof source === "string" && !isResultInput(source) ? source : "",
        );
      }
      // Result transfers own pairing, destination replacement and zero-width no-op semantics.
      // Keep them on the same preparation path as direct calls.
      let ownsSource =
        (registration !== undefined &&
          this.core.hasMatchingPreEditHandler(registration.name, input)) ||
        ((registration?.name === "copy" || registration?.name === "move") &&
          (isResultInput(input.path) || isResultInput(input.target)));
      // Do not replace an invalid explicit selector with an inferred one. Validation and
      // presentation of rejected calls belong to the tool.
      try {
        registration?.validateInput?.(input);
      } catch {
        ownsSource = true;
      }
      // Only local, single-source Read/Search references can share immutable batch snapshots.
      // Keep the caller's input intact for every boundary call.
      const candidate = { ...input };
      const implicitAnchors: Record<string, string> = {};
      const scopedSources: Record<string, string> = {};
      const inferred = new Map<string, string>();
      try {
        if (
          registration &&
          !ownsSource &&
          !isWholeFileInvocation(registration.wholeFileOperation, input)
        ) {
          const target = input[registration.source.field];
          await runWithinToolDeadline(
            event.toolName,
            typeof target === "string" && target.length > 0 ? target : context.cwd,
            EDIT_EXECUTION_TIMEOUT_MS,
            context.signal,
            "not-applied",
            async (signal) => {
              const resolverContext = { cwd: context.cwd, signal };
              for (const descriptor of [
                registration.source,
                ...(registration.source.targets ?? []),
              ]) {
                const value = input[descriptor.field];
                if (typeof value !== "string" || value.length === 0) continue;
                if (
                  value.startsWith("RESULT#") &&
                  !this.snapshotResults.has(value) &&
                  !this.resultTargets.referenceName(value).startsWith("SEARCH#")
                ) {
                  // Pending edit results and other resource-owned selections remain boundaries.
                  ownsSource = true;
                  continue;
                }
                if (isReadOnlyResult(this.resultTargets, value, context.cwd)) {
                  ownsSource = true;
                  continue;
                }
                const result = await this.core
                  .textTargetResolver()
                  .tryResolve(value, resolverContext);
                signal.throwIfAborted();
                if (result.kind === "not-handled") continue;
                const source =
                  result.kind === "resolved"
                    ? localSnapshotSource(
                        this.resultTargets.referenceName(value),
                        result.targets,
                        this.snapshotResults,
                      )
                    : undefined;
                const firstAnchor = implicitSourceAnchor(registration, descriptor.field, input);
                if (source === undefined || firstAnchor === undefined) {
                  ownsSource = true;
                  continue;
                }
                candidate[descriptor.field] = source;
                // RESULT sources constrain explicit endpoints; textual Search sources also
                // contribute their implicit selection. Retain references for each replan.
                if (
                  value.startsWith("RESULT#") &&
                  (registration.anchors ?? []).some(
                    (anchor) =>
                      anchor.sourceField === descriptor.field &&
                      isMutationAnchorValue(anchor, input[anchor.field]),
                  )
                ) {
                  const scope = resolveResultScope(this.resultTargets, value, context.cwd);
                  if (!scope.complete) {
                    ownsSource = true;
                    continue;
                  }
                  scopedSources[descriptor.field] = this.resultTargets.register(
                    scope.targets,
                    context.cwd,
                  );
                } else if (isMutationAnchorValue(firstAnchor, input[firstAnchor.field]))
                  implicitAnchors[firstAnchor.field] = value;
                else candidate[firstAnchor.field] = value;
              }
              for (const anchor of registration.anchors ?? []) {
                const value = input[anchor.field];
                if (!isMutationAnchorValue(anchor, value)) continue;
                if (
                  value.startsWith("RESULT#") &&
                  !this.snapshotResults.has(value) &&
                  !this.resultTargets.referenceName(value).startsWith("SEARCH#")
                ) {
                  ownsSource = true;
                  continue;
                }
                if (isReadOnlyResult(this.resultTargets, value, context.cwd)) {
                  ownsSource = true;
                  continue;
                }
                const targets = await this.core.resolveTextAnchorResources(
                  value,
                  anchor.kinds,
                  resolverContext,
                );
                signal.throwIfAborted();
                if (targets === undefined) continue;
                const source = localSnapshotSource(
                  this.resultTargets.referenceName(value),
                  targets,
                  this.snapshotResults,
                );
                if (source === undefined) {
                  ownsSource = true;
                  continue;
                }
                const previous = inferred.get(anchor.sourceField);
                if (previous !== undefined && previous !== source) ownsSource = true;
                inferred.set(anchor.sourceField, source);
                if (!candidate[anchor.sourceField]) candidate[anchor.sourceField] = source;
              }
              if (
                registration.source.inherited &&
                !candidate[registration.source.field] &&
                !ownsSource
              ) {
                const source =
                  script.pending.entries.at(-1)?.path ?? getLastResolvedResource(pi)?.source;
                if (source !== undefined) candidate[registration.source.field] = source;
              }
            },
            (error) => {
              throw error;
            },
          );
        }
      } catch (error) {
        context.signal?.throwIfAborted();
        if (error instanceof ToolDeadlineError) return { block: true, reason: error.message };
        if (!(error instanceof TextAnchorResourceResolutionError)) throw error;
        // Classification is only an optimization. Let the tool handle rejected references
        // so a failed child call keeps its normal result and the script can continue.
        ownsSource = true;
      }
      if (
        registration &&
        !ownsSource &&
        !script.context.cwd.startsWith("ssh://") &&
        isBatchable(this.core, registration, candidate)
      ) {
        Object.assign(input, candidate);
        this.invocations.set(event.toolCallId, {
          script,
          input: candidate,
          implicitAnchors,
          scopedSources,
        });
        return;
      }
      const work = script.scheduler.run(
        undefined,
        () => this.commit(script),
        script.cancellation.signal,
        {
          waitTimeoutMs: EDIT_WAIT_TIMEOUT_MS,
          waitFor: "the preceding editor batch",
        },
      );
      script.tail = work.then(
        () => undefined,
        () => undefined,
      );
      if (!(await work))
        return {
          block: true,
          reason:
            "Editor batch failed before this tool. See the Codemode result; do not replay accepted edits automatically.",
        };
      return;
    });
    pi.on("tool_result", async (event) => {
      // Read issues trusted text selections; non-text and multi-source results stay boundaries.
      if (event.toolName === "read" && !event.isError) {
        const outcome = event.structuredContent;
        if (
          outcome !== null &&
          typeof outcome === "object" &&
          "status" in outcome &&
          outcome.status === "success" &&
          "data" in outcome
        ) {
          const data = outcome.data;
          if (
            data !== null &&
            typeof data === "object" &&
            "kind" in data &&
            data.kind === "text" &&
            "target" in data &&
            typeof data.target === "string"
          )
            this.snapshotResults.add(data.target);
        }
      }
      // These handles come from the Search owner, never from caller-supplied coordinates.
      if (event.toolName === "search" && !event.isError) {
        const details = event.details;
        const payload =
          details !== null && typeof details === "object" && "payload" in details
            ? details.payload
            : undefined;
        if (payload !== null && typeof payload === "object" && "target" in payload) {
          if (typeof payload.target === "string") this.snapshotResults.add(payload.target);
          if ("matchTargets" in payload && Array.isArray(payload.matchTargets))
            for (const target of payload.matchTargets)
              if (typeof target === "string") this.snapshotResults.add(target);
        }
      }
      this.scopedInvocations.get(event.toolCallId)?.unfinishedCalls.delete(event.toolCallId);
      this.invocations.delete(event.toolCallId);
      this.scopedInvocations.delete(event.toolCallId);
      const script = this.scripts.get(event.toolCallId);
      if (!script) return;
      script.closed = true;
      const texts = event.content
        .filter((block) => block.type === "text")
        .map((block) => block.text);
      let executionError =
        texts
          .join("\n")
          .match(
            /(?:^|\n)(Script error:\nScript (?:aborted|timed out):[^\n]*\n\n(?:Tool calls made before the failure[^\n]*|No tool calls were made\.))(?![\s\S]*\nScript error:\n)/u,
          )?.[1] ?? "";
      const executionDetails = event.details;
      if (
        event.isError &&
        executionDetails !== null &&
        typeof executionDetails === "object" &&
        "fullOutputPath" in executionDetails &&
        typeof executionDetails.fullOutputPath === "string"
      ) {
        try {
          const output = await readFile(executionDetails.fullOutputPath, "utf8");
          // A timeout has one engine error line followed by the call summary, not a JavaScript stack.
          const matches = [
            ...output.matchAll(
              /(?:^|\n)(Script error:\nScript (?:aborted|timed out):[^\n]*\n\n(?:Tool calls made before the failure[^\n]*|No tool calls were made\.))/gu,
            ),
          ];
          const match = matches.at(-1);
          executionError =
            match !== undefined &&
            !output.slice(match.index + match[0].length).includes("Script error:\n")
              ? (match[1] ?? "")
              : "";
        } catch {
          // Use the returned output when its complete artifact is unavailable.
        }
      }
      const interrupted =
        script.context.signal?.aborted ||
        (event.isError && /^Script error:\nScript (?:aborted|timed out):/u.test(executionError));
      if (interrupted) script.cancellation.abort();
      await script.tail;
      if (interrupted) {
        if (script.pending.entries.length > 0) {
          const error = resultError(
            "The operation was interrupted before writing. No file was changed.",
            "CANCELLED",
          );
          const registrations = new Map(
            this.core.getMutationTools().map((tool) => [tool.name, tool]),
          );
          const operations = script.pending.entries.map((entry) => ({
            id: entry.callId,
            operation: entry.op,
            effect: "not-applied" as const,
            errors: [error],
            files: mergedFiles(
              [...mutationSources(requiredValue(registrations.get(entry.op)), entry).values()].map(
                (source) => ({ source, effect: "not-applied" as const }),
              ),
            ),
          }));
          script.reports.push({
            status: "error",
            errors: [error],
            data: {
              operation: "batch",
              effect: "not-applied",
              operations,
              files: [...script.pending.snapshots.keys()].map((source) => ({
                source,
                effect: "not-applied",
              })),
            },
          });
          script.errors.push(error.message);
          for (const entry of script.pending.entries) {
            const target = script.targets.get(entry.callId);
            if (target) this.resultTargets.reject(target, error.message);
          }
          script.pending = pendingBatch();
        }
      } else await this.commit(script);
      if (interrupted) {
        for (const [id, source] of script.unfinishedCalls) {
          if (
            script.presentations.some((presentation) => presentation.calls.includes(id)) ||
            script.reports.some((report) =>
              report.data?.operations.some((operation) => operation.id === id),
            )
          )
            continue;
          // Cancellation is not a result. Do not guess whether a resolver already wrote.
          const message =
            "The operation was interrupted. Its file effects are unknown.\nRead the affected files before retrying.";
          const presentation = new MutationPresentation({
            ok: false,
            path: source,
            fileChangedStatement: message,
            errors: [{ path: source, code: "CANCELLED" }],
          });
          const result: AgentToolResult<FileMutationBatchResult> = {
            content: [new FileMutationAgentResult(presentation).toTextContent()],
            details: { results: [presentation], effect: "unknown" },
            isError: true,
          };
          script.results.push(presentation);
          script.presentations.push({ parentToolCallId: script.id, calls: [id], result });
        }
      }
      try {
        await this.core.enqueueFileOperation(
          () =>
            script.postEdits.finish(
              (outcome) => {
                const index = script.results.findLastIndex(
                  (item) => item.data.path === outcome.after.source,
                );
                if (index < 0) {
                  const statuses = outcome.postEditContributions
                    .map((item) => item.data)
                    .filter(isDiffStatusContribution)
                    .flatMap((item) => item.diffStatuses);
                  let recorded = false;
                  for (const [slot, presentation] of script.presentations.entries()) {
                    const action = appliedFileAction(presentation.result);
                    if (action?.target !== outcome.after.source) continue;
                    recorded = true;
                    script.presentations[slot] = {
                      ...presentation,
                      result: {
                        ...presentation.result,
                        details: {
                          ...presentation.result.details,
                          metadata: {
                            ...presentation.result.details.metadata,
                            semanticAction: { ...action, diffStatuses: statuses },
                          },
                        },
                      },
                    };
                  }
                  if (recorded && statuses.length > 0)
                    script.results.push(
                      new MutationPresentation({
                        ok: true,
                        path: outcome.after.source,
                        files: [{ path: outcome.after.source, action: "edited" }],
                        diffStatuses: statuses,
                        formatting: outcome.postEditContributions
                          .map((item) => item.data)
                          .findLast(isFormattingContribution)?.formatting ?? {
                          status: "not-reported",
                        },
                      }),
                    );
                  return;
                }
                const previous = requiredValue(script.results[index]).data;
                const updated = new MutationPresentation({
                  ...previous,
                  afterContent: outcome.after.content,
                  afterDocument: outcome.after,
                  formatting: outcome.postEditContributions
                    .map((item) => item.data)
                    .findLast(isFormattingContribution)?.formatting ?? { status: "not-reported" },
                  // Statuses of the edit itself, such as a symbol text fallback, stay beside
                  // the final post-edit ones; the script result is where the model reads them.
                  diffStatuses: [
                    ...(previous.diffStatuses ?? []).filter(
                      (status) => status.origin === "pre-edit",
                    ),
                    ...outcome.postEditContributions
                      .map((item) => item.data)
                      .filter(isDiffStatusContribution)
                      .flatMap((item) => item.diffStatuses),
                  ],
                });
                replaceScriptResult(script, requiredValue(script.results[index]), updated);
              },
              (source, error) => {
                const reason = error instanceof Error ? error.message : String(error);
                const failure = { code: "POST_EDIT_FAILED", message: reason, source };
                for (const previous of script.results.filter(
                  (result) => result.data.path === source,
                )) {
                  replaceScriptResult(
                    script,
                    previous,
                    new MutationPresentation({
                      ok: false,
                      path: source,
                      errors: [{ path: source, code: failure.code, reason }],
                      fileChangedStatement:
                        "The edit was saved, but final processing failed. Final text is not confirmed. Run Read/Search before editing this resource again.",
                    }),
                  );
                }
                for (const [index, report] of script.reports.entries()) {
                  if (!report.data?.files.some((file) => file.source === source)) continue;
                  script.reports[index] = {
                    ...report,
                    status: report.status === "success" ? "partial" : report.status,
                    errors: [...report.errors, failure],
                  };
                }
              },
            ),
          undefined,
          { cwd: script.context.cwd, sources: script.postEdits.sources() },
        );
      } catch (error) {
        script.errors.push(error instanceof Error ? error.message : String(error));
      }
      // Nested panels are frozen on message_end. Publish final snapshots before history is saved.
      for (const presentation of script.presentations) {
        const results = presentation.result.details.results ?? [];
        this.pi.events.emit(NATIVE_EDIT_BATCH_EVENT, {
          ...presentation,
          result: {
            ...presentation.result,
            // Refresh file text after post-edit work; results without files (provider actions) keep their own text.
            content:
              results.length === 0
                ? presentation.result.content
                : [new FileMutationAgentResult(results).toTextContent()],
          },
        } satisfies NativeEditBatchEvent);
      }
      this.scripts.delete(event.toolCallId);
      // Write already returned its compact receipt to the script. Keep full user panels,
      // but do not append their file text outside explicit script output.
      const parentResults = script.results.filter(
        (result) => !result.ok || !script.completedWrites.has(result),
      );
      if (
        script.results.length === 0 &&
        script.summaries.length === 0 &&
        script.errors.length === 0
      )
        return;
      const failed = script.errors.length > 0;
      const content = event.content.map((block) =>
        failed && block.type === "text"
          ? { ...block, text: block.text.replace(/^Script completed\n/u, "Script failed\n") }
          : block,
      );
      if (script.summaries.length > 0 || failed)
        content.push({
          type: "text",
          text: `Editor batches: ${script.summaries.filter((batch) => batch.applied).length} committed.${failed ? "\n" + script.errors.join("\n") : ""}`,
        });
      const scriptEdits = parentResults.filter(isScriptEdit);
      const shownResults = parentResults.filter((result) => !isScriptEdit(result));
      const notices = script.results
        .filter((result) => result.ok && !shownResults.includes(result))
        .flatMap(completedWriteNotices);
      const report = [...savedLines(scriptEdits, script.context.cwd), ...new Set(notices)];
      if (report.length > 0) content.push({ type: "text", text: report.join("\n") });
      if (shownResults.length > 0) {
        content.push(new FileMutationAgentResult(shownResults).toTextContent());
      }
      const details =
        typeof event.details === "object" && event.details !== null ? event.details : {};
      return {
        content,
        details: {
          ...details,
          editorBatches: script.summaries,
          editorBatchResults: script.reports,
        },
        ...(event.structuredContent === undefined
          ? {}
          : { structuredContent: event.structuredContent }),
        isError: event.isError || failed,
      };
    });
    const clear = () => {
      for (const script of this.scripts.values()) {
        script.closed = true;
        script.cancellation.abort();
      }
      this.scripts.clear();
      this.invocations.clear();
      this.scopedInvocations.clear();
    };
    pi.on("agent_end", clear);
    pi.on("session_shutdown", clear);
    pi.on("session_start", () => this.snapshotResults.clear());
    pi.on("session_shutdown", () => this.snapshotResults.clear());
  }

  /** Share post-edit state while allowing Write to finish its own processing immediately. */
  runPostEdits<T>(id: string, work: () => T, immediate: boolean): T {
    const script = this.scopedInvocations.get(id);
    return script ? script.postEdits.run(work, immediate) : work();
  }

  /** Include applied, non-batched mutations in the script's final post-edit presentation. */
  recordMutation(
    id: string,
    toolName: string,
    result: AgentToolResult<FileMutationBatchResult>,
  ): void {
    const script = this.scopedInvocations.get(id);
    if (script && !script.closed) script.unfinishedCalls.delete(id);
    if (
      !script ||
      script.closed ||
      result.details.effect === "not-applied" ||
      (!result.details.results?.some((item) => item.data.ok === true) &&
        appliedFileAction(result) === undefined)
    )
      return;
    const results = result.details.results ?? [];
    script.results.push(...results);
    if (toolName === "write") for (const item of results) script.completedWrites.add(item);
    script.presentations.push({ parentToolCallId: script.id, calls: [id], result });
  }
  execute(
    id: string,
    registration: AnyTextMutationToolRegistration,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: ExtensionContext,
  ): Promise<AgentToolResult<FileMutationBatchResult>> | undefined {
    const invocation = this.invocations.get(id);
    if (!invocation) return undefined;
    const { script, implicitAnchors, scopedSources } = invocation;
    input = invocation.input;
    script.callOrder.set(id, script.callOrder.size);
    const sources = [...mutationSources(registration, input).values()].map((source) =>
      source.startsWith("file://")
        ? fileURLToPath(source)
        : path.resolve(context.cwd, source.startsWith("@") ? source.slice(1) : source),
    );
    const effectiveSignal =
      signal === undefined
        ? script.cancellation.signal
        : AbortSignal.any([signal, script.cancellation.signal]);
    const work = script.scheduler.run(
      Promise.all(sources.map((source) => resourceAccesses(source, context.cwd, "write"))).then(
        (sets) => sets.flat(),
      ),
      () =>
        this.accept(
          script,
          id,
          registration,
          input,
          effectiveSignal,
          context,
          implicitAnchors,
          scopedSources,
        ),
      effectiveSignal,
      { waitTimeoutMs: EDIT_WAIT_TIMEOUT_MS, waitFor: sources.join(", ") || "the editor batch" },
    );
    script.tail = Promise.allSettled([script.tail, work]).then(() => undefined);
    return work;
  }

  private async accept(
    script: ScriptBatch,
    id: string,
    registration: AnyTextMutationToolRegistration,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    context: ExtensionContext,
    implicitAnchors: Readonly<Record<string, string>>,
    scopedSources: Readonly<Record<string, string>>,
  ): Promise<AgentToolResult<FileMutationBatchResult>> {
    signal?.throwIfAborted();
    assertOpen(script);
    const normalized = { ...input };
    for (const descriptor of [registration.source, ...(registration.source.targets ?? [])]) {
      const source = normalized[descriptor.field];
      if (typeof source === "string" && source.length > 0)
        normalized[descriptor.field] = source.startsWith("file://")
          ? fileURLToPath(source)
          : path.resolve(context.cwd, source.startsWith("@") ? source.slice(1) : source);
    }
    const entry: TextBatchEntry = {
      ...normalized,
      implicitAnchors,
      scopedSources,
      callId: id,
      op: registration.name,
      path: String(normalized[registration.source.field]),
    };
    const batch = script.pending;
    // Read every file of the batch: a change by another writer replans earlier calls too.
    const requests = new Map(batch.requests);
    for (const source of mutationSources(registration, entry).values())
      requests.set(source, {
        source,
        read: true,
        ...(registration.name === "write" && { allowReadFailure: true }),
        ...(batch.existence.has(source) && { expectedExistence: batch.existence.get(source) }),
      });
    const order = (left: { callId: string }, right: { callId: string }) =>
      requiredValue(script.callOrder.get(left.callId)) -
      requiredValue(script.callOrder.get(right.callId));
    const planning: { plan?: PlannedTextBatch; replanned?: boolean; cause?: unknown } = {};
    const preview = await this.core.previewTexts(
      [...requests.values()],
      { cwd: context.cwd, ...(signal !== undefined && { signal }) },
      async (texts, resolveAnchor) => {
        try {
          const changed = [...batch.snapshots].some(
            ([source, expected]) => texts.get(source) !== expected,
          );
          if (changed) {
            // Another writer changed a file of the batch. Content anchors find their text in the
            // current file; a call whose anchor is gone stays accepted and fails at commit alone.
            const plan = await planRegisteredTextBatch(
              new Map(this.core.getMutationTools().map((tool) => [tool.name, tool])),
              { edits: [...batch.entries, entry].sort(order) },
              texts,
              resolveAnchor,
              context,
              signal,
              () => {},
              undefined,
              this.core.checkSpan,
            );
            const own = plan.failures.find((failure) => failure.callId === id);
            if (own !== undefined) throw own.error;
            planning.plan = plan;
            planning.replanned = true;
          } else
            planning.plan = await planRegisteredTextBatch(
              new Map([[registration.name, registration]]),
              { edits: [entry], failureMode: "abort" },
              texts,
              resolveAnchor,
              context,
              signal,
              () => {},
              batch.plan,
              this.core.checkSpan,
            );
          return { changes: planning.plan.changes, result: planning.plan };
        } catch (error) {
          planning.cause = error;
          throw error;
        }
      },
    );
    if (preview.kind === "failed") {
      const result = await buildFailedTextMutationResult(
        this.core,
        {
          code: "INVALID_REQUEST",
          source: entry.path,
          message: preview.reason,
          cause: planning.cause,
        },
        context,
        "not-applied",
        allMatchesRetry(registration.name, input, this.resultTargets),
      );
      return { ...result, isError: true };
    }
    signal?.throwIfAborted();
    assertOpen(script);
    if (!planning.plan) throw new Error("Editor batch planning did not complete.");
    for (const resource of preview.resources) {
      batch.snapshots.set(resource.path, resource.beforeContent);
      batch.existence.set(resource.path, resource.existed ?? true);
    }
    for (const [source, request] of requests) batch.requests.set(source, request);
    batch.entries.push(entry);
    batch.entries.sort(order);
    batch.plan = planning.replanned
      ? planning.plan
      : {
          changes: new Map([...batch.plan.changes, ...planning.plan.changes]),
          mutations: [...batch.plan.mutations, ...planning.plan.mutations].sort(order),
          failures: [...batch.plan.failures, ...planning.plan.failures],
        };
    const target = ["replace", "insert", "write", "copy", "move"].includes(registration.name)
      ? this.resultTargets.reserve(context.cwd)
      : undefined;
    if (target) script.targets.set(id, target);
    const unchanged = planning.plan.mutations
      .filter((planned) => planned.callId === id)
      .every(({ mutation }) => isAlreadyDoneMutation(mutation, batch.snapshots));
    const details = {
      results: [],
      source: entry.path,
      resolvedBy: preview.resources.find((resource) => resource.path === entry.path)?.resolvedBy,
      nativeEditBatch: { parentToolCallId: script.id, state: "accepted" },
      ...(target ? { metadata: { resultTarget: target } } : {}),
    };
    return {
      content: [
        {
          type: "text",
          text: unchanged
            ? ALREADY_DONE_TEXT
            : registration.name === "copy"
              ? `Copy destination: ${typeof normalized.target === "string" ? normalized.target : entry.path}`
              : `Accepted ${registration.name} for ${entry.path}. Check the final Codemode result for applied changes.`,
        },
      ],
      details,
    };
  }

  private async settleTargets(
    script: ScriptBatch,
    batch: PendingBatch,
    journal: BatchExecutionJournal,
    completions: readonly TextEditCompletion[],
    signal: AbortSignal,
  ): Promise<void> {
    let mapped: ReturnType<typeof committedMutationTargets>;
    try {
      mapped = committedMutationTargets(
        batch.plan.mutations.map(({ callId, mutation }) => ({ callId, edits: mutation.edits })),
        completions,
        batch.snapshots,
      );
    } catch (error) {
      for (const entry of batch.entries) {
        const target = script.targets.get(entry.callId);
        if (target)
          this.resultTargets.reject(target, error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const calls = journal.snapshot();
    for (const entry of batch.entries) {
      const reference = script.targets.get(entry.callId);
      if (!reference) continue;
      const targets = mapped.get(entry.callId);
      if (calls.find((call) => call.callId === entry.callId)?.state !== "completed" || !targets) {
        this.resultTargets.reject(
          reference,
          "This operation did not produce confirmed filesystem targets.",
        );
        continue;
      }
      try {
        await this.resultTargets.verify({ targets, complete: true }, signal);
        signal.throwIfAborted();
        this.resultTargets.confirm(reference, targets, script.context.cwd);
      } catch (error) {
        this.resultTargets.reject(
          reference,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  private async commit(script: ScriptBatch): Promise<boolean> {
    const batch = script.pending;
    if (batch.entries.length === 0) return true;
    script.pending = pendingBatch();
    const journal = new BatchExecutionJournal(batch.entries.map((entry) => entry.callId));
    const registrations = new Map(this.core.getMutationTools().map((tool) => [tool.name, tool]));
    const signal =
      script.context.signal === undefined
        ? script.cancellation.signal
        : AbortSignal.any([script.context.signal, script.cancellation.signal]);
    const callsUnchanged = () =>
      new Map(
        batch.plan.mutations.map(({ callId, mutation }) => {
          const sources = unchangedSources(mutation, batch.snapshots);
          return [
            callId,
            { sources, all: sources.size > 0 && sources.size === mutation.edits.size },
          ] as const;
        }),
      );
    let unchangedCalls = callsUnchanged();
    let observedSources: string[] = [];
    const record = (
      outcome: StructuredResult<MutationData>,
      results: readonly FileMutationResult[] = [],
    ): boolean => {
      // Only explicit rollback evidence overrides the journal's call-wide effect.
      const reportedFiles = new Map<string, MutationData["files"][number]>(
        results.flatMap(({ data }) => [
          ...(data.rollback?.restoredSources ?? []).map(
            (source) => [source, { source, effect: "not-applied" as const }] as const,
          ),
          ...(data.rollback?.failedSources ?? []).map(
            (source) => [source, { source, effect: "unknown" as const }] as const,
          ),
        ]),
      );
      const calls = journal.snapshot();
      const effects = calls.map((call) => ({
        id: call.callId,
        operation: requiredValue(batch.entries.find((entry) => entry.callId === call.callId)).op,
        effect:
          call.state === "completed" && unchangedCalls.get(call.callId)?.all
            ? ("not-applied" as const)
            : call.state === "completed" || call.state === "failed-applied"
              ? ("applied" as const)
              : call.state === "failed-unknown" || call.state === "running"
                ? ("unknown" as const)
                : ("not-applied" as const),
        errors: call.failure === undefined ? [] : [resultError(call.failure.error)],
      }));
      // The files of each call with the call's own effect; a file it left unchanged is not-applied.
      const plannedFiles = new Map(
        effects.map((operation) => {
          const entry = requiredValue(batch.entries.find((entry) => entry.callId === operation.id));
          const registration = requiredValue(registrations.get(entry.op));
          const mutation = batch.plan.mutations.find(
            (item) => item.callId === operation.id,
          )?.mutation;
          return [
            operation.id,
            [...mutationSources(registration, entry).values()].map((source) => ({
              source,
              effect:
                mutation?.edits.has(source) === false ||
                unchangedCalls.get(operation.id)?.sources.has(source) === true
                  ? ("not-applied" as const)
                  : operation.effect,
            })),
          ] as const;
        }),
      );
      // A written file is applied and rollback evidence replaces the journal's effect.
      const withEvidence = (file: MutationData["files"][number]) =>
        observedSources.includes(file.source)
          ? { ...file, effect: "applied" as const }
          : (reportedFiles.get(file.source) ?? file);
      const operations = effects.map((operation) => ({
        ...operation,
        // A call that changed no file keeps that, even when a peer wrote the same file.
        files: mergedFiles(
          requiredValue(plannedFiles.get(operation.id)).map((file) =>
            file.effect === "not-applied" ? file : withEvidence(file),
          ),
        ),
      }));
      const files = mergedFiles([
        ...[...plannedFiles.values()].flat(),
        ...observedSources.map((source) => ({ source, effect: "applied" as const })),
      ]).map(withEvidence);
      const errors = [
        ...new Map(
          [...outcome.errors, ...operations.flatMap((operation) => operation.errors)].map(
            (error) => [JSON.stringify(error), error],
          ),
        ).values(),
      ];
      const completed = calls.every((call) => call.state === "completed");
      if (!completed && errors.length === 0)
        errors.push(resultError("Editor batch did not complete", "BATCH_FAILED"));
      script.reports.push({
        status: receiptStatus(errors, operations),
        errors,
        data: {
          ...outcome.data,
          operation: "batch",
          effect: receiptEffect(files),
          files,
          operations,
        },
      });
      script.summaries.push({
        calls: calls.map((call) => ({ id: call.callId, state: call.state })),
        applied:
          operations.some((operation) => operation.effect === "applied") ||
          observedSources.length > 0,
      });
      if (!completed) script.errors.push(failedBatchSummary(calls, batch.entries, script.ordinals));
      else if (outcome.status === "error")
        script.errors.push(...outcome.errors.map(({ message }) => message));
      return completed && outcome.status !== "error";
    };
    try {
      signal.throwIfAborted();
      const captured = await runWithinToolDeadline(
        "editor batch",
        [...batch.requests.keys()].join(", "),
        EDIT_EXECUTION_TIMEOUT_MS,
        signal,
        "not-applied",
        async (deadlineSignal) => {
          const result = await withTextEditOrigin(this.core, script.id, () =>
            script.postEdits.run(() =>
              captureScriptMutation(this.core, () =>
                executeRegisteredTextBatch(
                  this.core,
                  registrations,
                  { edits: batch.entries, expectedExistence: batch.existence },
                  deadlineSignal,
                  undefined,
                  script.context,
                  journal.reporter(),
                  () => {},
                  // Results and targets describe what was written: the plan of the last attempt.
                  (plan, snapshots) => {
                    batch.plan = plan;
                    batch.snapshots.clear();
                    for (const [source, content] of snapshots) batch.snapshots.set(source, content);
                    unchangedCalls = callsUnchanged();
                  },
                ),
              ),
            ),
          );
          deadlineSignal.throwIfAborted();
          observedSources = result.completions.map((completion) => completion.resourceSource);
          if (result.kind === "failed") throw result.error;
          await this.settleTargets(script, batch, journal, result.completions, deadlineSignal);
          return result;
        },
        (error) => {
          throw error;
        },
      );
      const alreadyDone =
        captured.completions.length === 0 &&
        journal
          .snapshot()
          .every((call) => call.state === "completed" && unchangedCalls.get(call.callId)?.all)
          ? alreadyDoneToolResult(
              batch.plan.mutations.map(({ mutation }) => mutation),
              batch.snapshots,
            )
          : undefined;
      const value =
        alreadyDone === undefined
          ? captured.value
          : {
              ...captured.value,
              content: alreadyDone.content,
              details: {
                ...captured.value.details,
                effect: "not-applied" as const,
                results: alreadyDone.details.results,
              },
            };
      script.results.push(...(value.details.results ?? []));
      const presentation = {
        parentToolCallId: script.id,
        calls: batch.entries.map((entry) => entry.callId),
        unchangedCalls: journal
          .snapshot()
          .filter((call) => call.state === "completed" && unchangedCalls.get(call.callId)?.all)
          .map((call) => call.callId),
        ...(value.details.mutationResults === undefined
          ? {}
          : { mutationResults: value.details.mutationResults }),
        result: value,
      } satisfies NativeEditBatchEvent;
      script.presentations.push(presentation);
      this.pi.events.emit(NATIVE_EDIT_BATCH_EVENT, presentation);
      return record(
        mutationOutcome(value, "batch", captured.completions),
        value.details.results ?? [],
      );
    } catch (error) {
      journal.markRunningUnknown(error);
      const problem = resultError(error);
      // Verification may be what timed out. Retire pending handles without doing more I/O.
      for (const entry of batch.entries) {
        const reference = script.targets.get(entry.callId);
        if (reference) this.resultTargets.reject(reference, problem.message);
      }
      return record({ status: "error", errors: [problem] });
    }
  }
}

const coordinators = new WeakMap<TextEditorCore, NativeTextEditBatchCoordinator>();

/** Share deferred post-edit state, or finish this operation's processing before return. */
export function runNativePostEditScope<T>(
  core: TextEditorCore,
  id: string,
  work: () => T,
  immediate = false,
): T {
  const coordinator = coordinators.get(core);
  return withTextEditOrigin(core, id, () =>
    coordinator ? coordinator.runPostEdits(id, work, immediate) : work(),
  );
}

/** Retain immediate child results for final user panels and deferred processing failures. */
export function recordNativeTextMutation(
  core: TextEditorCore,
  id: string,
  toolName: string,
  result: AgentToolResult<FileMutationBatchResult>,
): void {
  coordinators.get(core)?.recordMutation(id, toolName, result);
}
/** Attach accumulating editor batches to native Codemode's public parent/child lifecycle. */
export function registerNativeTextEditBatching(pi: ExtensionAPI, core: TextEditorCore): void {
  coordinators.set(core, new NativeTextEditBatchCoordinator(core, pi));
}

/** Accept one nested text mutation, or leave a non-batched call on its normal execution path. */
export function executeNativeTextEditBatch(
  core: TextEditorCore,
  id: string,
  registration: AnyTextMutationToolRegistration,
  input: Readonly<Record<string, unknown>>,
  signal: AbortSignal | undefined,
  context: ExtensionContext,
): Promise<AgentToolResult<FileMutationBatchResult>> | undefined {
  return coordinators.get(core)?.execute(id, registration, input, signal, context);
}
