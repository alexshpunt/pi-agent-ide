import { requiredValue } from "pi-agent-invariant";
import { MAX_ANCHOR_EXCERPT_LENGTH, quoteAnchorExcerpt } from "#src/api/anchor-excerpt.ts";
import {
  ResourceError,
  resourceErrorMetadataOf,
  reportToolEffect,
  resultValueId,
  resultValueReference,
  withProviderReason,
  type ResourceErrorMetadata,
} from "pi-agent-resource";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import type { TextEditCompletion } from "#src/api/edit-completion.ts";
import type { TextAnchorRejection, TextSelectionRange, TextTarget } from "pi-agent-text";

import {
  type AgentToolResult,
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import {
  type FileMutationBatchResult,
  FileMutationResult,
  type MutationResultPresentation,
  type MutationDiffStatus,
  type MutationOperationReceipt,
} from "#src/api/mutation-result.ts";
import {
  isMutationAnchorValue,
  TextMutationInputError,
  mutationSource,
  type TextMutation,
  type TextMutationAnchorField,
  type TextMutationContext,
  type PairedAnchorStart,
  type TextMutationEdit,
  type TextMutationToolRegistration,
  type TextSemanticMutationResult,
  withoutEmptyOptionalAnchors,
} from "#src/api/mutation-tool.ts";
import {
  isFormattingContribution,
  isDiffStatusContribution,
  isTextMutationResultContributionData,
} from "#src/api/post-edit.ts";
import {
  formatStaleAnchorMessage,
  type StaleAnchorMessageDetails,
} from "#src/api/stale-anchor-message.ts";
import { createUnifiedDiff } from "#src/core/mutation-result/diff.ts";
import { finalStateLineNumbers } from "#src/core/mutation-result/final-state-fragment.ts";
import { imageWriteResult, planImageWrite } from "#src/core/image-write.ts";
import { FileMutationAgentResult } from "#src/core/mutation-result/file-mutation-agent-result.ts";
import { presentAnchorCandidates, type AnchorCandidates } from "#src/core/anchor-candidates.ts";
import { readTextAnchorRecovery } from "#src/core/text-anchor-recovery.ts";
import { applyTextChanges, TextChangeDocument } from "#src/core/text-change-engine.ts";
import {
  resolvedTextAnchorNotice,
  resolvedTextAnchorType,
  TextAnchorResolutionError,
  TextAnchorResourceResolutionError,
} from "#src/core/text-anchor-registry.ts";
import {
  describeScope,
  resolveResultScope,
  scopeRangeIndices,
  scopeWindow,
} from "./result-scope.ts";
import { executeTextToolWithBatch } from "#src/core/text-edit-batch-registrar.ts";
import { retryWhenSourceChanged, SOURCE_CHANGED } from "#src/core/source-change-retry.ts";
import {
  executeNativeTextEditBatch,
  runNativePostEditScope,
  recordNativeTextMutation,
} from "#src/core/native-text-edit-batch.ts";
import {
  attachCommittedMutationTarget,
  attachWriteTarget,
  describeUnavailableCopyTarget,
  isAlreadyDoneMutation,
} from "./mutation-result-targets.ts";
import {
  alreadyDoneFileResult,
  alreadyDoneTargets,
  alreadyDoneToolResult,
  isAlreadyDone,
} from "./already-done.ts";
import { wholeFileResultSource } from "./result-input.ts";
import { guardWholeFileWrite, type FileWriteObservations } from "./file-write-observations.ts";
import {
  bindContextAliases,
  canonicalizeContextEdits,
  findSourceAliases,
  type SourceAliases,
} from "./source-aliases.ts";
import { TEXT_SEARCH_ANCHOR_KIND } from "#src/api/plugin-protocol.ts";
import { checkRawEditingSelectorTypes, sourceSelectors } from "#src/api/text-selector-fields.ts";
import { isResultInput, prepareResultTransfer } from "./result-transfer.ts";
import { expandReferenceList } from "./reference-list.ts";
import {
  contextualizeTextMutationAnchorError,
  TextMutationAnchorAggregateError,
  TextMutationAnchorCandidatesError,
  TextMutationAnchorResolutionError,
} from "#src/core/text-mutation-anchor-error.ts";
import {
  TOOL_CALL_INTERCEPTION_ANCHOR_RENDER_PATCH,
  type ToolCallInterceptionRenderStore,
  withToolCallInterceptionRendering,
} from "#src/core/tool-call-interceptor/rendering.ts";

import type { TextEditExecutionOutcome, TextPreEditState } from "#src/api/edit-pipeline.ts";
import type {
  TextMutationPreviewOutcome,
  TextMutationPreviewRequest,
} from "#src/api/mutation-preview.ts";
import type {
  ResolveResourceTextAnchor,
  TextEditorCore,
  TextResourceEditFailure,
  TextResourceEditOutcome,
  TextResourceEditRequest,
  TextPresentedLines,
  TextResourcesEditOutcome,
} from "#src/core/text-editor-core.ts";
import { renderTextAnchor, stripSearchHighlights, type TextAnchor } from "pi-agent-text";
import { TextSelectionAnchor } from "#src/api/text-selection-anchor.ts";
import type { ToolCallAnchorRenderState } from "pi-agent-tool-call-interception";
import type { Static, TSchema } from "typebox";
import { executeWholeFileTool, isWholeFileInvocation } from "#src/core/file-operation-tools.ts";
import { writeAgentResult } from "./write-agent-result.ts";
import { assertToolCallArgumentsNotBlocked } from "./tool-call-interceptor/coordinator.ts";
import { mutationResultSchema, structuredMutation } from "./structured-result.ts";
import type { ResultImageStore, ResultTargetStore } from "pi-agent-resource";

/** Build a mutation tool; host events report terminal filesystem approvals to Herdr. */
export function createTextTool<TParameters extends TSchema>(
  core: TextEditorCore,
  definition: TextMutationToolRegistration<TParameters>,
  annotations: ToolCallInterceptionRenderStore,
  getLastResolvedSource: () => string | undefined,
  resultTargets?: ResultTargetStore,
  events?: Pick<ExtensionAPI["events"], "emit">,
  resultImages?: ResultImageStore,
  observations?: FileWriteObservations,
): ToolDefinition<TParameters, FileMutationBatchResult> {
  const renderer = core.getToolRenderer(definition.name);
  const initialRenderCall = renderer?.renderCall;
  const initialRenderResult = renderer?.renderResult;

  const tool = withToolCallInterceptionRendering<TParameters, FileMutationBatchResult, unknown>(
    defineTool<TParameters, FileMutationBatchResult, unknown>({
      name: definition.name,
      exposure: "direct",
      namespace: {
        name: "ide_edit",
        description: "Edit files and live IDE resources with guarded operations.",
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      label: definition.name,

      promptSnippet: definition.promptSnippet,
      promptGuidelines: definition.promptGuidelines && [...definition.promptGuidelines],
      description: definition.description,
      parameters: definition.parameters,
      outputSchema: mutationResultSchema(definition.name),
      prepareArguments: (arguments_) => {
        assertToolCallArgumentsNotBlocked(events, arguments_);
        checkRawEditingSelectorTypes(definition.name, arguments_);
        // oxlint-disable-next-line typescript/no-unsafe-return -- TypeBox resolves only concrete tool schemas.
        return prepareGuardedArguments(
          definition.parameters,
          arguments_,
          definition.source.inherited ? definition.source.field : undefined,
          getLastResolvedSource(),
          definition.anchors ?? [],
          definition.wholeFileOperation !== undefined,
        );
      },
      ...(renderer?.renderShell !== undefined && { renderShell: renderer.renderShell }),
      ...(initialRenderCall !== undefined && {
        renderCall: (...arguments_: Parameters<typeof initialRenderCall>) =>
          (core.getToolRenderer(definition.name)?.renderCall ?? initialRenderCall)(...arguments_),
      }),
      ...(initialRenderResult !== undefined && {
        renderResult: (...arguments_: Parameters<typeof initialRenderResult>) =>
          (core.getToolRenderer(definition.name)?.renderResult ?? initialRenderResult)(
            ...arguments_,
          ),
      }),
      async execute(toolCallId, parameters, signal, onUpdate, context) {
        reportToolEffect("not-applied");
        let plannedEdits: ReadonlyMap<string, TextMutationEdit> | undefined;
        const unchangedPlan = { snapshots: new Map<string, string>() };
        const captured = await runNativePostEditScope(
          core,
          toolCallId,
          () =>
            captureScriptMutation(core, async () => {
              const execute = async (): Promise<AgentToolResult<FileMutationBatchResult>> => {
                let input = asMutationParameters<TParameters>(parameters);
                let expectedWriteContent: string | undefined;
                try {
                  definition.validateInput?.(input);
                } catch (error) {
                  return failureToolResult(
                    mutationSource(definition, input),
                    error instanceof TextMutationInputError ? error.code : "INVALID_MUTATION_INPUT",
                    errorMessage(error),
                    "not-applied",
                  );
                }
                // The IDE replaces a value with an id by its reference before the call; a host
                // without its result store cannot, and must not ignore the selector.
                const valueAnchors = (definition.anchors ?? []).filter(
                  ({ field }) => resultValueId(input[field]) !== undefined,
                );
                if (valueAnchors.length > 0) {
                  try {
                    if (resultTargets === undefined)
                      throw new Error("Result targets are unavailable.");
                    input = {
                      ...input,
                      ...Object.fromEntries(
                        valueAnchors.map(({ field }) => [
                          field,
                          resultValueReference(resultTargets, input[field], context.cwd),
                        ]),
                      ),
                    };
                  } catch (error) {
                    signal?.throwIfAborted();
                    return failureToolResult(
                      "",
                      "RESULT_INPUT_REJECTED",
                      errorMessage(error),
                      "not-applied",
                    );
                  }
                }
                if (definition.name === "write") {
                  const written = await writeImageContent(
                    core,
                    resultImages,
                    input,
                    context.cwd,
                    signal,
                  );
                  if (written !== undefined) return written;
                }
                if (
                  ["replace", "write", "delete", "undo", "insert"].includes(definition.name) &&
                  isResultInput(input[definition.source.field])
                ) {
                  try {
                    if (resultTargets === undefined)
                      throw new Error("Result targets are unavailable.");
                    const sourceInput: unknown = input[definition.source.field];
                    const expanded = Array.isArray(sourceInput)
                      ? await expandReferenceList(
                          core,
                          resultTargets,
                          sourceInput,
                          context.cwd,
                          signal,
                        )
                      : sourceInput;
                    // With selectors, the result is only their scope.
                    const scoped = (definition.anchors ?? []).some(
                      (anchor) =>
                        anchor.sourceField === definition.source.field &&
                        isMutationAnchorValue(anchor, input[anchor.field]),
                    );
                    if (scoped && Array.isArray(sourceInput) && sourceInput.length > 1)
                      throw new Error(
                        "A result list cannot be combined with explicit selectors. Omit text selectors to edit every listed target, or pass one result as path to select inside it. No targets were edited.",
                      );
                    const selected = scoped
                      ? resolveResultScope(resultTargets, expanded, context.cwd)
                      : resultTargets.resolve(expanded, context.cwd, { forEdit: true });
                    if (!selected.complete)
                      throw new Error(
                        "Incomplete result targets cannot establish a complete edit. Run Search again with a higher limit or a narrower query, then use the complete result.",
                      );
                    // A whole-file write needs the selected text now. Other edits compare it with
                    // the file under the file lock, and a write by another process in between
                    // runs the edit again on the current text instead of failing here.
                    if (definition.name === "write" || definition.name === "undo") {
                      await resultTargets.verify(selected, signal);
                      wholeFileResultSource(selected, definition.name);
                      if (definition.name === "write")
                        expectedWriteContent = requiredValue(selected.targets[0]).expectedContent;
                    }
                    if (selected.targets.length === 0)
                      return {
                        content: [{ type: "text", text: "Empty result target set; no changes." }],
                        details: {
                          results: [],
                          effect: "not-applied",
                          metadata: { emptyTargets: true },
                        },
                      };
                    input = {
                      ...input,
                      [definition.source.field]:
                        (scoped || Array.isArray(expanded)) &&
                        !core.hasMatchingPreEditHandler(definition.name, input)
                          ? resultTargets.register(selected.targets, context.cwd, selected.complete)
                          : resultTargets.source(expanded, context.cwd),
                    };
                  } catch (error) {
                    signal?.throwIfAborted();
                    return failureToolResult(
                      "",
                      resultInputFailureCode(error),
                      errorMessage(error),
                      "not-applied",
                    );
                  }
                }
                let executionDefinition = definition;
                let verifyFileSource: (() => Promise<void>) | undefined;
                if (
                  (definition.name === "copy" || definition.name === "move") &&
                  (isResultInput(input.path) || isResultInput(input.target))
                ) {
                  try {
                    if (resultTargets === undefined)
                      throw new Error("Result targets are unavailable.");
                    const expanded: Record<string, unknown> = { ...input };
                    // Source and destination lists report together, so one call shows every problem.
                    const problems: string[] = [];
                    for (const field of ["path", "target"]) {
                      const value = expanded[field];
                      if (!Array.isArray(value)) continue;
                      try {
                        expanded[field] = await expandReferenceList(
                          core,
                          resultTargets,
                          value,
                          context.cwd,
                          signal,
                        );
                      } catch (error) {
                        signal?.throwIfAborted();
                        problems.push(`${field}: ${errorMessage(error)}`);
                      }
                    }
                    if (problems.length > 0) throw new Error(problems.join("\n"));
                    const prepared = await prepareResultTransfer(
                      definition.name,
                      expanded,
                      resultTargets,
                      context.cwd,
                      signal,
                    );
                    input = asMutationParameters<TParameters>(prepared.input);
                    verifyFileSource = prepared.verifyFileSource;
                    if (prepared.noOpTarget !== undefined)
                      return {
                        content: [
                          {
                            type: "text",
                            text: "No changes: zero-width selections. The result selects the unchanged destination points.",
                          },
                        ],
                        details: {
                          results: [],
                          effect: "not-applied",
                          metadata: { resultTarget: prepared.noOpTarget },
                        },
                      };
                    if (prepared.empty)
                      return {
                        content: [
                          {
                            type: "text",
                            text:
                              definition.name === "copy"
                                ? "No changes: empty selection."
                                : "Empty result target set; no changes.",
                          },
                        ],
                        details: {
                          results: [],
                          effect: "not-applied",
                          metadata: { emptyTargets: true },
                        },
                      };
                    if (prepared.mutate !== undefined)
                      executionDefinition = { ...definition, mutate: prepared.mutate };
                  } catch (error) {
                    signal?.throwIfAborted();
                    return failureToolResult(
                      "",
                      resultInputFailureCode(error),
                      errorMessage(error),
                      "not-applied",
                    );
                  }
                }
                const directDefinition = executionDefinition;
                executionDefinition = {
                  ...directDefinition,
                  mutate: async (mutationContext, arguments_) => {
                    const mutation = canonicalizeContextEdits(
                      await directDefinition.mutate(mutationContext, arguments_),
                      mutationContext,
                    );
                    plannedEdits = mutation.edits;
                    for (const source of mutation.edits.keys())
                      unchangedPlan.snapshots.set(
                        source,
                        mutationContext.documentFor(source).content,
                      );
                    return mutation;
                  },
                };
                const queued = executeNativeTextEditBatch(
                  core,
                  toolCallId,
                  definition,
                  input,
                  signal,
                  context,
                );
                if (queued !== undefined) return queued;
                if (definition.direct?.matches(input) === true) {
                  try {
                    signal?.throwIfAborted();
                    reportToolEffect("unknown");
                    const action = await definition.direct.execute(
                      { cwd: context.cwd, ...(signal !== undefined && { signal }) },
                      input,
                    );
                    return semanticActionResult(action);
                  } catch (error) {
                    const code =
                      error !== null && typeof error === "object" && "code" in error
                        ? String(error.code)
                        : "DIRECT_MUTATION_FAILED";
                    return failureToolResult(
                      "transaction" in input ? String(input.transaction) : "",
                      code,
                      error instanceof ResourceError
                        ? withProviderReason(`${error.code}: ${error.source}`, error)
                        : error instanceof Error
                          ? error.message
                          : String(error),
                      declaredMutationEffect(error),
                    );
                  }
                }
                if (
                  isWholeFileInvocation(definition.wholeFileOperation, input) &&
                  core.getSemanticMutationHandler(definition.name, input) === undefined
                ) {
                  return executeWholeFileTool(
                    core,
                    definition.wholeFileOperation,
                    input,
                    signal,
                    context,
                    verifyFileSource,
                    events,
                  );
                }
                const directExecute = () =>
                  executeTextMutation(
                    core,
                    executionDefinition,
                    input,
                    signal,
                    context,
                    (field, state) =>
                      annotations.resolveArguments(toolCallId, {
                        [TOOL_CALL_INTERCEPTION_ANCHOR_RENDER_PATCH]: { [field]: state },
                      }),
                    getLastResolvedSource(),
                    definition.name === "write"
                      ? guardWholeFileWrite(observations, expectedWriteContent)
                      : undefined,
                    resultTargets,
                  );
                return directExecute();
              };
              return executeTextToolWithBatch(toolCallId, execute, signal, onUpdate, context);
            }),
          definition.name === "write",
        );
        if (captured.kind === "failed") {
          const failed = failureToolResult(
            "",
            "EXECUTION_FAILED",
            errorMessage(captured.error),
            "unknown",
            undefined,
            undefined,
            definition.name === "copy",
          );
          return structuredMutation(
            definition.name === "write"
              ? writeAgentResult(
                  failed,
                  captured.completions,
                  asMutationParameters<TParameters>(parameters)[definition.source.field],
                )
              : failed,
            definition.name,
            captured.completions,
            toolCallId,
          );
        }
        const completedValue = captured.value;
        // Live-resource actions have their own receipts, not filesystem editor batches.
        if (
          captured.completions.every(
            (completion) =>
              completion.resolvedBy === "filesystem" ||
              completion.resourceSource.startsWith("ssh://"),
          )
        )
          recordNativeTextMutation(core, toolCallId, definition.name, completedValue);
        const value =
          resultTargets &&
          ["replace", "insert", "write", "copy", "move", "undo"].includes(definition.name)
            ? definition.name === "write"
              ? await attachWriteTarget(
                  completedValue,
                  core,
                  resultTargets,
                  context.cwd,
                  signal,
                  captured.completions,
                )
              : await attachCommittedMutationTarget(
                  completedValue,
                  captured.completions,
                  core,
                  resultTargets,
                  toolCallId,
                  context.cwd,
                  signal,
                  definition.name === "undo",
                  plannedEdits,
                  definition.name === "copy" || definition.name === "move",
                  unchangedPlan.snapshots,
                )
            : completedValue;
        return structuredMutation(
          definition.name === "copy"
            ? describeUnavailableCopyTarget(value)
            : definition.name === "write"
              ? writeAgentResult(
                  value,
                  captured.completions,
                  asMutationParameters<TParameters>(parameters)[definition.source.field],
                )
              : value,
          definition.name,
          captured.completions,
          toolCallId,
        );
      },
    }),
    annotations,
  );
  let fieldDescriptionsKey = "";
  let describedParameters = definition.parameters;
  Object.defineProperty(tool, "parameters", {
    enumerable: true,
    get(): TParameters {
      const properties = (definition.parameters as { properties?: Record<string, TSchema> })
        .properties;
      if (properties === undefined) return definition.parameters;
      const additions = Object.keys(properties).map(
        (field) => [field, core.renderToolFieldDescription(definition.name, field)] as const,
      );
      const key = JSON.stringify(additions);
      if (key === fieldDescriptionsKey) return describedParameters;
      fieldDescriptionsKey = key;
      const described = { ...properties };
      for (const [field, addition] of additions) {
        if (addition === undefined) continue;
        const base = described[field] as TSchema & { description?: string };
        described[field] = {
          ...base,
          description: [base.description, addition].filter(Boolean).join(" "),
        };
      }
      describedParameters = { ...definition.parameters, properties: described };
      return describedParameters;
    },
  });
  Object.defineProperty(tool, "description", {
    enumerable: true,
    get(): string {
      return [
        definition.description,
        core.renderToolPromptGuideline(definition.name) ?? "",
        definition.source.inherited &&
        !["delete", "undo", "insert", "move", "copy", "replace"].includes(definition.name)
          ? definition.wholeFileOperation === undefined
            ? `When ${definition.source.field} is omitted, the tool can reuse the file identified by the supplied anchor, the last read, or the preceding edit in the same batch.`
            : `When ${definition.source.field} is omitted, the tool can reuse the file identified by a supplied text anchor.`
          : "",
      ]
        .filter(Boolean)
        .join("\n");
    },
  });
  return tool;
}

function prepareGuardedArguments<TParameters extends TSchema>(
  schema: TParameters,
  arguments_: unknown,
  sourceField: string | undefined,
  lastResolvedSource: string | undefined,
  anchorFields: NonNullable<TextMutationToolRegistration["anchors"]>,
  hasWholeFileMode: boolean,
): ReturnType<
  NonNullable<ToolDefinition<TParameters, FileMutationBatchResult>["prepareArguments"]>
> {
  const prepared = withoutEmptyOptionalAnchors(
    anchorFields,
    arguments_ !== null && typeof arguments_ === "object" && !Array.isArray(arguments_)
      ? { ...(arguments_ as Record<string, unknown>) }
      : {},
  );
  const required = (schema as { required?: unknown }).required;
  const properties = (schema as { properties?: Record<string, { type?: unknown }> }).properties;

  // Anchor ownership is asynchronous; defer its source fallback until resources resolve.
  // A value with an id, such as a Search match in Codemode, becomes its RESULT# reference later.
  const hasExplicitAnchor = anchorFields.some(
    (descriptor) =>
      isMutationAnchorValue(descriptor, prepared[descriptor.field]) ||
      resultValueId(prepared[descriptor.field]) !== undefined,
  );
  if (
    sourceField !== undefined &&
    !(sourceField in prepared) &&
    lastResolvedSource !== undefined &&
    !hasExplicitAnchor &&
    !hasWholeFileMode
  ) {
    prepared[sourceField] = lastResolvedSource;
  }

  if (Array.isArray(required)) {
    for (const field of required) {
      if (
        typeof field === "string" &&
        !(field in prepared) &&
        properties?.[field]?.type === "string"
      ) {
        prepared[field] = "";
      }
    }
  }

  // oxlint-disable-next-line typescript/no-unsafe-return -- TypeBox resolves only concrete tool schemas.
  return prepared as ReturnType<
    NonNullable<ToolDefinition<TParameters, FileMutationBatchResult>["prepareArguments"]>
  >;
}

interface ResolvedMutationSources {
  readonly fields: ReadonlyMap<string, string>;
  readonly anchors: ReadonlyMap<string, readonly string[]>;
  readonly implicitTargets: ReadonlyMap<string, readonly TextTarget[]>;
  readonly targets: readonly TextTarget[];
  readonly resources: readonly string[];
  /** Other names of resources in `resources`, such as a relative path for an absolute one. */
  readonly aliases: SourceAliases;
  /**
   * Selections of `RESULT#` sources passed together with anchors, by source field. The anchors of
   * that field resolve inside these ranges instead of adding to them.
   */
  readonly scopes: ReadonlyMap<string, readonly TextTarget[]>;
}

/** A textual Search source supplies the implicit selection to the active opening selector. */
export function implicitSourceAnchor(
  definition: TextMutationToolRegistration,
  sourceField: string,
  input: Readonly<Record<string, unknown>>,
) {
  const anchors = definition.anchors?.filter((anchor) => anchor.sourceField === sourceField);
  return (
    anchors?.find((anchor) => isMutationAnchorValue(anchor, input[anchor.field])) ?? anchors?.[0]
  );
}

/** Whether a source field holds a result whose selection limits the field's anchors. */
function isScopedSourceField(
  definition: TextMutationToolRegistration,
  input: Readonly<Record<string, unknown>>,
  field: string,
): boolean {
  const value = input[field];
  return (
    typeof value === "string" &&
    value.startsWith("RESULT#") &&
    (definition.anchors ?? []).some(
      (descriptor) =>
        descriptor.sourceField === field &&
        isMutationAnchorValue(descriptor, input[descriptor.field]),
    )
  );
}

async function resolveMutationSources(
  core: TextEditorCore,
  definition: TextMutationToolRegistration,
  input: Readonly<Record<string, unknown>>,
  context: { readonly cwd: string; readonly signal?: AbortSignal },
  lastResolvedSource?: string,
): Promise<ResolvedMutationSources> {
  definition.validateInput?.(input);
  const expandedByAnchor = new Map<string, readonly TextTarget[]>();
  const expandedBySourceField = new Map<string, readonly TextTarget[]>();
  const expandedFromExplicitSource = new Set<string>();
  const sourceSelections = new Map<string, readonly TextTarget[]>();
  const scopes = new Map<string, readonly TextTarget[]>();
  const explicitlyScopedSourceFields = new Set<string>();
  const allKinds = [
    ...new Set((definition.anchors ?? []).flatMap((descriptor) => descriptor.kinds)),
  ];
  const resolveTargets = async (
    value: string,
    field: string,
    source: string,
  ): Promise<readonly TextTarget[] | undefined> => {
    try {
      return await core.resolveTextAnchorResources(
        value,
        value.startsWith("RESULT#") ? [...allKinds, TEXT_SEARCH_ANCHOR_KIND] : allKinds,
        context,
      );
    } catch (error) {
      throw contextualizeTextMutationAnchorError(error, definition.name, field, source, value);
    }
  };

  for (const descriptor of definition.anchors ?? []) {
    const value = input[descriptor.field];
    if (!isMutationAnchorValue(descriptor, value)) continue;
    const expanded = await resolveTargets(
      value,
      descriptor.field,
      typeof input[descriptor.sourceField] === "string"
        ? String(input[descriptor.sourceField])
        : "",
    );
    if (expanded === undefined) continue;
    expandedByAnchor.set(descriptor.field, expanded);
    const existingTargets = expandedBySourceField.get(descriptor.sourceField);
    if (existingTargets !== undefined && !sameTargetSources(existingTargets, expanded)) {
      throw new Error(`Incompatible targets for ${descriptor.sourceField}.`);
    }
    expandedBySourceField.set(
      descriptor.sourceField,
      mergeTargets(expandedBySourceField.get(descriptor.sourceField) ?? [], expanded),
    );
  }

  for (const descriptor of [definition.source, ...(definition.source.targets ?? [])]) {
    const explicit = input[descriptor.field];
    if (typeof explicit !== "string" || explicit.length === 0) continue;
    const expanded = await resolveTargets(explicit, descriptor.field, explicit);
    if (expanded !== undefined) {
      expandedFromExplicitSource.add(descriptor.field);
      if (isScopedSourceField(definition, input, descriptor.field))
        scopes.set(descriptor.field, expanded);
      else sourceSelections.set(descriptor.field, expanded);
      expandedBySourceField.set(
        descriptor.field,
        mergeTargets(expandedBySourceField.get(descriptor.field) ?? [], expanded),
      );
    }
  }

  const fields = new Map<string, string>();
  const sourceDescriptors = [definition.source, ...(definition.source.targets ?? [])];
  for (const descriptor of sourceDescriptors) {
    const explicit = input[descriptor.field];
    const explicitSource =
      typeof explicit === "string" && explicit.length > 0 ? explicit : undefined;
    const fallback = "fallbackTo" in descriptor ? fields.get(descriptor.fallbackTo) : undefined;
    let expanded = expandedBySourceField.get(descriptor.field);
    if (expanded !== undefined) {
      if (explicitSource !== undefined && !expandedFromExplicitSource.has(descriptor.field)) {
        const scoped = expanded.filter((target) =>
          sameResource(explicitSource, target.source, context.cwd),
        );

        if (scoped.length === 0) {
          throw new Error(`Anchor does not belong to ${explicitSource}.`);
        }

        if (scoped.length !== expanded.length) {
          expanded = scoped;
          expandedBySourceField.set(descriptor.field, scoped);
          explicitlyScopedSourceFields.add(descriptor.field);
        }
      }
      fields.set(descriptor.field, requiredValue(expanded[0]).source);
      continue;
    }
    // Resource-owning anchors win. Only an omitted primary source may use read history.
    const inherited =
      descriptor.field === definition.source.field &&
      definition.source.inherited === true &&
      !(descriptor.field in input)
        ? lastResolvedSource
        : undefined;
    const source = explicitSource ?? fallback ?? inherited;
    if (source === undefined) throw new Error(`${descriptor.field} is required`);
    fields.set(descriptor.field, source);
  }

  const anchors = new Map<string, readonly string[]>();
  const implicitTargets = new Map<string, readonly TextTarget[]>();
  for (const descriptor of definition.anchors ?? []) {
    const targets = sourceSelections.get(descriptor.sourceField);
    const firstAnchor = implicitSourceAnchor(definition, descriptor.sourceField, input);

    const hasExplicitAnchor = isMutationAnchorValue(descriptor, input[descriptor.field]);
    const hasImplicitSourceSelection = expandedFromExplicitSource.has(descriptor.sourceField);
    if (!hasExplicitAnchor && !hasImplicitSourceSelection) continue;
    // A sibling endpoint can identify the file, but must not contribute its
    // selected ranges to this endpoint. Only a typed source supplies a selection.
    if (
      targets !== undefined &&
      hasImplicitSourceSelection &&
      definition.name !== "undo" &&
      descriptor.field === firstAnchor?.field
    ) {
      implicitTargets.set(descriptor.field, targets);
    }
  }

  for (const descriptor of definition.anchors ?? []) {
    const expanded = expandedByAnchor.get(descriptor.field);
    const value = input[descriptor.field];

    if (typeof value === "string" && !isMutationAnchorValue(descriptor, value)) continue;
    const source = fields.get(descriptor.sourceField);
    if (expanded !== undefined) {
      anchors.set(
        descriptor.field,
        source !== undefined &&
          (expanded.length === 1 || explicitlyScopedSourceFields.has(descriptor.sourceField))
          ? [source]
          : [...new Set(expanded.map((target) => target.source))],
      );
    } else if (source !== undefined) {
      const selected = expandedBySourceField.get(descriptor.sourceField);
      const explicitAnchor = input[descriptor.field];
      anchors.set(
        descriptor.field,
        selected !== undefined && typeof explicitAnchor === "string" && explicitAnchor.length > 0
          ? [...new Set(selected.map((target) => target.source))]
          : [source],
      );
    }
    // An anchor of a scoped source resolves in each file of the scope, whatever it names itself.
    const scope = scopes.get(descriptor.sourceField);
    if (scope !== undefined && isMutationAnchorValue(descriptor, value))
      anchors.set(descriptor.field, [...new Set(scope.map((target) => target.source))]);
  }
  const targets = [...expandedBySourceField.values()]
    .flat()
    .reduce<TextTarget[]>((all, target) => mergeTargets(all, [target]), []);
  // One file named differently by its fields and selections (relative, absolute or symlinked)
  // is one resource: edits to it must share a single document.
  const aliases = await findSourceAliases(
    [...fields.values(), ...targets.map((target) => target.source)],
    context.cwd,
  );
  const canonical = (source: string): string => aliases.get(source) ?? source;
  const canonicalTargets = (selected: readonly TextTarget[]): TextTarget[] =>
    selected.reduce<TextTarget[]>(
      (all, target) => mergeTargets(all, [{ ...target, source: canonical(target.source) }]),
      [],
    );
  const resolvedFields = new Map([...fields].map(([field, source]) => [field, canonical(source)]));
  const resolvedTargets = canonicalTargets(targets);
  return {
    fields: resolvedFields,
    anchors: new Map(
      [...anchors].map(([field, sources]) => [field, [...new Set(sources.map(canonical))]]),
    ),
    implicitTargets: new Map(
      [...implicitTargets].map(([field, selected]) => [field, canonicalTargets(selected)]),
    ),
    targets: resolvedTargets,
    resources: [
      ...new Set([...resolvedFields.values(), ...resolvedTargets.map((target) => target.source)]),
    ],
    aliases,
    scopes: new Map([...scopes].map(([field, selected]) => [field, canonicalTargets(selected)])),
  };
}

function sameTargetSources(left: readonly TextTarget[], right: readonly TextTarget[]): boolean {
  const leftSources = new Set(left.map((target) => target.source));
  const rightSources = new Set(right.map((target) => target.source));
  return (
    leftSources.size === rightSources.size &&
    [...leftSources].every((source) => rightSources.has(source))
  );
}

function mergeTargets(left: readonly TextTarget[], right: readonly TextTarget[]): TextTarget[] {
  const merged = new Map<string, TextTarget>();
  for (const target of [...left, ...right]) {
    const previous = merged.get(target.source);
    if (previous === undefined) {
      merged.set(target.source, target);
      continue;
    }
    if (
      previous.expectedContent !== undefined &&
      target.expectedContent !== undefined &&
      previous.expectedContent !== target.expectedContent
    )
      // Two references were resolved moments apart while another session wrote the file. Like
      // any changed source, the edit runs again and resolves both on the current text.
      throw Object.assign(
        new Error("Selections refer to different source revisions. Read the source again."),
        { code: SOURCE_CHANGED },
      );
    const ranges = [...(previous.ranges ?? []), ...(target.ranges ?? [])];
    merged.set(target.source, {
      source: target.source,
      expectedContent: target.expectedContent ?? previous.expectedContent,
      ...(ranges.length > 0 && { ranges: deduplicateRanges(ranges) }),
    });
  }
  return [...merged.values()];
}

function selectionRangeKey(range: TextSelectionRange): string {
  return JSON.stringify({ start: range.start, end: range.end });
}

function deduplicateRanges(ranges: readonly TextSelectionRange[]): readonly TextSelectionRange[] {
  const merged = new Map<string, TextSelectionRange>();
  for (const range of ranges) {
    const key = selectionRangeKey(range);
    const previous = merged.get(key);
    merged.set(key, {
      ...range,
      ...(previous?.linewise === true || range.linewise === true ? { linewise: true } : {}),
    });
  }
  return [...merged.values()];
}

function naturalLineSelection(content: string, lineNumber: number): TextSelectionRange {
  const lines = content.split("\n");
  const line = lines[lineNumber - 1];
  if (line === undefined) {
    throw new Error(`Position anchor line ${lineNumber} is outside the source.`);
  }
  const hasFollowingLine = lineNumber < lines.length;
  return {
    start: { lineNumber, column: 0 },
    end: hasFollowingLine
      ? { lineNumber: lineNumber + 1, column: 0 }
      : { lineNumber, column: line.length },
    linewise: true,
  };
}

function mergeResolvedAnchors(
  documentFor: (source: string) => TextChangeDocument,
  field: string,
  explicit: ReadonlyMap<string, TextAnchor>,
  implicit: ReadonlyMap<string, TextSelectionAnchor>,
): ReadonlyMap<string, TextAnchor> {
  const sources = new Set([...explicit.keys(), ...implicit.keys()]);
  return new Map(
    [...sources].map((source) => {
      const explicitAnchor = explicit.get(source);
      const implicitAnchor = implicit.get(source);
      if (explicitAnchor === undefined) return [source, requiredValue(implicitAnchor)] as const;
      if (implicitAnchor === undefined) return [source, explicitAnchor] as const;

      const explicitSelection = TextSelectionAnchor.is(explicitAnchor)
        ? explicitAnchor
        : new TextSelectionAnchor(field, source, [
            naturalLineSelection(documentFor(source).content, explicitAnchor.lineNumber),
          ]);
      const ranges = [...explicitSelection.ranges, ...implicitAnchor.ranges].sort(
        (left, right) =>
          left.start.lineNumber - right.start.lineNumber || left.start.column - right.start.column,
      );
      const unique = deduplicateRanges(ranges);
      for (let index = 1; index < unique.length; index++) {
        const previous = requiredValue(unique[index - 1]);
        const current = requiredValue(unique[index]);
        if (
          current.start.lineNumber < previous.end.lineNumber ||
          (current.start.lineNumber === previous.end.lineNumber &&
            current.start.column < previous.end.column)
        ) {
          throw new Error(`Anchor ${field} selections overlap or are ambiguous.`);
        }
      }
      // A typed source can duplicate an explicit selection that carries endpoint ranges.
      // Keep the explicit endpoint extent when deduplicating that selection.
      const explicitEndpoints = explicitSelection.endpointRanges;
      const endpoints =
        explicitEndpoints === undefined
          ? undefined
          : new Map(
              explicitSelection.ranges.map((range, index) => [
                selectionRangeKey(range),
                requiredValue(explicitEndpoints[index]),
              ]),
            );
      return [
        source,
        new TextSelectionAnchor(
          field,
          source,
          unique,
          endpoints === undefined
            ? undefined
            : unique.map((range) => endpoints.get(selectionRangeKey(range)) ?? range),
        ),
      ] as const;
    }),
  );
}
interface MutationExecutionContext extends TextMutationContext {
  resultPresentationFor(source: string): MutationResultPresentation;
  readonly selectorNotices: readonly { source: string; field: string; notice: string }[];
}

interface ExecutedTextMutation extends TextMutation {
  readonly resultPresentations: ReadonlyMap<string, MutationResultPresentation>;
  readonly unchangedWrite?: { readonly source: string; readonly content: string };
  /** Text of each edited source before the edit, to name targets that already had their text. */
  readonly snapshots?: ReadonlyMap<string, string>;
}

export function createMutationContext(
  definition: TextMutationToolRegistration,
  input: Readonly<Record<string, unknown>>,
  invocation: { readonly cwd: string; readonly signal?: AbortSignal },
  sources: ResolvedMutationSources,
  texts: ReadonlyMap<string, string>,
  resolveResourceAnchor: ResolveResourceTextAnchor,
  publishAnchorRenderState?: (field: string, state: ToolCallAnchorRenderState) => void,
  checkSpan?: TextEditorCore["checkSpan"],
): MutationExecutionContext {
  const documents = new Map(
    [...texts].map(([source, text]) => [source, new TextChangeDocument(text)]),
  );
  const anchorCache = new Map<string, Promise<ReadonlyMap<string, TextAnchor>>>();

  const majorAnchorSources = new Set<string>();
  const selectorNotices: MutationExecutionContext["selectorNotices"][number][] = [];
  const recordResolvedAnchor = (
    field: string,
    source: string,
    value: string,
    anchor: TextAnchor,
  ) => {
    if (resolvedTextAnchorType(anchor) === "major") majorAnchorSources.add(source);
    const notice = resolvedTextAnchorNotice(anchor);
    if (notice !== undefined) selectorNotices.push({ source, field, notice });
    const rendered = renderTextAnchor(anchor, value, { source, anchor });
    publishAnchorRenderState?.(field, {
      kind: "resolved",
      full: rendered.full,
      compact: rendered.compact,
      resolverId: rendered.resolverId,
    });
  };
  const sourceFor = (field: string): string => {
    const source = sources.fields.get(field);

    if (source === undefined) {
      throw new Error(`Unknown mutation source field ${field}`);
    }

    return source;
  };
  const documentFor = (requested: string): TextChangeDocument => {
    const source = sources.aliases.get(requested) ?? requested;
    const document = documents.get(source);

    if (document === undefined) {
      throw new Error(`Unknown mutation resource ${source}`);
    }

    return document;
  };
  /** Where each independent selection lies in the scoped source. */
  const scopedPlacements = new Map<
    string,
    { readonly source: string; readonly indices: readonly number[] }
  >();
  /** Resolve an anchor inside the selection of the result passed as its source. */
  const resolveScopedAnchor = async (
    field: string,
    descriptor: TextMutationAnchorField,
    value: string,
    scope: readonly TextTarget[],
    start?: PairedAnchorStart,
  ): Promise<ReadonlyMap<string, TextAnchor>> => {
    const describe = (target: TextTarget) =>
      describeScope(target.source, target.ranges ?? [], documentFor(target.source), invocation.cwd);
    const rejection = (
      target: TextTarget,
      code: TextAnchorRejection["code"],
      reason: string,
      searchHighlightRetry?: string,
    ): TextMutationAnchorResolutionError =>
      new TextMutationAnchorResolutionError(
        definition.name,
        field,
        target.source,
        value,
        new TextAnchorResolutionError(reason, "result-scope", undefined, {
          code,
          reason,
          ...(searchHighlightRetry === undefined ? {} : { searchHighlightRetry }),
          ...((target.ranges ?? []).length > 0 && {
            contextRange: scopeWindow(target.ranges ?? []),
          }),
        }),
      );
    const attempts = await Promise.allSettled(
      scope.map(async (target) => {
        const ranges = target.ranges ?? [];
        let anchor: TextAnchor;
        try {
          anchor = await resolveResourceAnchor(
            target.source,
            value,
            descriptor.kinds,
            ranges.length === 0 ? undefined : ranges,
            start?.source === target.source ? start.offset : undefined,
          );
        } catch (error) {
          // Don't change which literals are ambiguous. Only narrow the suggested retries to
          // where a closing anchor could pair with this opening anchor.
          let retryScope: readonly TextSelectionRange[] | undefined;
          if (start !== undefined) {
            if (start.source !== target.source) {
              retryScope = [];
            } else if (ranges.length > 1) {
              const opening = [...scopedPlacements].find(
                ([other, placement]) =>
                  placement.source === start.source &&
                  (definition.anchors ?? []).some(
                    (sibling) =>
                      sibling.field === other && sibling.sourceField === descriptor.sourceField,
                  ),
              )?.[1];
              const range =
                opening?.indices.length === 1
                  ? ranges[requiredValue(opening.indices[0])]
                  : undefined;
              retryScope = range === undefined ? [] : [range];
            }
          }
          throw contextualizeTextMutationAnchorError(
            error instanceof TextAnchorResolutionError &&
              (ranges.length > 0 || retryScope !== undefined)
              ? error.withReason(
                  ranges.length === 0
                    ? error.message
                    : `${error.message.replace(/\.?$/u, ".")} The result selects ${describe(target)}.`,
                  ranges.length === 0
                    ? undefined
                    : (error.rejection?.contextRange ?? scopeWindow(ranges)),
                  retryScope,
                )
              : error,
            definition.name,
            field,
            target.source,
            value,
          );
        }
        const indices =
          ranges.length === 0 ? [0] : scopeRangeIndices(documentFor(target.source), anchor, ranges);
        if (indices === undefined)
          throw rejection(
            target,
            "invalid",
            `The anchor is outside the result's selection: ${describe(target)}. Use an anchor inside it, or pass the file path to edit elsewhere.`,
          );
        return { target, anchor, indices };
      }),
    );
    const checked = attempts.map((attempt, index) => {
      const failure = attempt.status === "rejected" ? (attempt.reason as unknown) : undefined;
      const rejection =
        failure instanceof TextMutationAnchorResolutionError
          ? failure.resolution.rejection
          : undefined;
      return {
        attempt,
        target: requiredValue(scope[index]),
        failure,
        rejection,
        fallback:
          attempt.status === "fulfilled"
            ? resolvedTextAnchorNotice(attempt.value.anchor) !== undefined
            : rejection?.searchHighlightRetry !== undefined,
      };
    });
    // A real match in any scoped source wins over a presentation fallback in another.
    const hasOriginalMatch = checked.some(
      ({ attempt, fallback, rejection }) =>
        !fallback &&
        (attempt.status === "fulfilled" ||
          rejection?.code === "ambiguous" ||
          rejection?.code === "outside-scope" ||
          rejection?.code === "before-start"),
    );
    const preferred = hasOriginalMatch ? checked.filter(({ fallback }) => !fallback) : checked;
    const resolved = preferred.flatMap(({ attempt }) =>
      attempt.status === "fulfilled" ? [attempt.value] : [],
    );
    const failures = preferred.flatMap(({ attempt, failure }) =>
      attempt.status === "rejected" ? [failure] : [],
    );
    // A file whose selection holds the anchor more than once holds it too.
    const ambiguous = preferred.flatMap(({ target, failure, rejection }) =>
      failure instanceof TextMutationAnchorResolutionError && rejection?.code === "ambiguous"
        ? [{ target, error: failure }]
        : [],
    );
    const holding = [...resolved, ...ambiguous].map(({ target }) => target);
    const placed = resolved[0];
    if (resolved.length !== 1 || placed === undefined || holding.length > 1) {
      publishAnchorRenderState?.(field, { kind: "failed" });
      const first = requiredValue(scope[0]);
      const unexpected = failures.find(
        (failure) => !(failure instanceof TextMutationAnchorResolutionError),
      );
      if (unexpected !== undefined)
        throw unexpected instanceof Error ? unexpected : new Error(errorMessage(unexpected));
      if (holding.length > 1) {
        const notice = resolved.flatMap(({ anchor }) => resolvedTextAnchorNotice(anchor))[0];
        const retryReason = ambiguous.find(
          ({ error }) => error.resolution.rejection?.searchHighlightRetry !== undefined,
        )?.error.resolution.rejection?.reason;
        const retry = notice ?? retryReason;
        throw rejection(
          first,
          "ambiguous",
          `The anchor matches in several files of the result: ${holding.map(describe).join("; ")}. ${retry === undefined ? "" : `${retry.replace(/\.?$/u, ".")} `}Pass the result of one file, or its path.`,
          retry === undefined ? undefined : stripSearchHighlights(value),
        );
      }
      // Every failure is an anchor rejection here; one file has exactly one.
      if (scope.length === 1) throw requiredValue(failures[0]) as TextMutationAnchorResolutionError;
      // Only one file holds the anchor, more than once.
      if (ambiguous[0] !== undefined) throw ambiguous[0].error;
      const relevant = preferred.find(({ fallback, rejection }) =>
        hasOriginalMatch
          ? preferred.length < checked.length &&
            (rejection?.code === "outside-scope" || rejection?.code === "before-start")
          : fallback,
      )?.failure;
      if (relevant instanceof TextMutationAnchorResolutionError) throw relevant;
      throw rejection(
        first,
        "missing",
        `The anchor is not inside the result's selection in any of its files: ${scope.map(describe).join("; ")}.`,
      );
    }
    const { target, anchor, indices } = placed;
    // A lone selector may select independent ranges. Paired endpoints must each select one
    // part of the same scope range, never the unselected text between ranges.
    for (const [other, placement] of scopedPlacements) {
      const sibling = (definition.anchors ?? []).find((candidate) => candidate.field === other);
      if (
        sibling?.sourceField === descriptor.sourceField &&
        placement.source === target.source &&
        (placement.indices.length !== 1 ||
          indices.length !== 1 ||
          placement.indices[0] !== indices[0])
      ) {
        publishAnchorRenderState?.(field, { kind: "failed" });
        throw rejection(
          target,
          "invalid",
          `The anchors ${other} and ${field} lie in different ranges of the result's selection: ${describe(target)}. Use anchors inside one range.`,
        );
      }
    }
    scopedPlacements.set(field, { source: target.source, indices });
    recordResolvedAnchor(field, target.source, value, anchor);
    return new Map([[target.source, anchor]]);
  };
  const resolveAnchors = (
    field: string,
    start?: PairedAnchorStart,
  ): Promise<ReadonlyMap<string, TextAnchor>> => {
    const cached = anchorCache.get(field);

    if (cached !== undefined) {
      return cached;
    }

    const pending = (async () => {
      const descriptor = (definition.anchors ?? []).find((anchor) => anchor.field === field);
      const value = input[field];
      const anchorSources = sources.anchors.get(field);
      const implicitTargets = sources.implicitTargets.get(field);

      if (descriptor === undefined) {
        throw new Error(`The ${definition.name} tool does not support selector "${field}".`);
      }

      const scope = sources.scopes.get(descriptor.sourceField);
      if (typeof value === "string" && scope !== undefined)
        return resolveScopedAnchor(field, descriptor, value, scope, start);

      const explicitAnchors =
        typeof value === "string" && anchorSources !== undefined
          ? new Map(
              await Promise.all(
                anchorSources.map(async (source) => {
                  try {
                    const anchor = await resolveResourceAnchor(
                      source,
                      value,
                      descriptor.kinds,
                      undefined,
                      start?.source === source ? start.offset : undefined,
                    );

                    recordResolvedAnchor(field, source, value, anchor);
                    return [source, anchor] as const;
                  } catch (error) {
                    publishAnchorRenderState?.(field, { kind: "failed" });
                    throw contextualizeTextMutationAnchorError(
                      error,
                      definition.name,
                      field,
                      source,
                      value,
                    );
                  }
                }),
              ),
            )
          : undefined;

      if (implicitTargets !== undefined) {
        const implicit = new Map(
          implicitTargets.map(
            (target) =>
              [
                target.source,
                new TextSelectionAnchor(field, target.source, target.ranges ?? []),
              ] as const,
          ),
        );
        if (explicitAnchors === undefined) return implicit;
        return mergeResolvedAnchors(documentFor, field, explicitAnchors, implicit);
      }

      if (explicitAnchors === undefined) {
        const example: Record<string, string> = {
          [definition.source.field]: sourceFor(definition.source.field),
        };
        if (descriptor.sourceField !== definition.source.field)
          example[descriptor.sourceField] = sourceFor(descriptor.sourceField);
        for (const selector of definition.anchors ?? []) {
          if (selector.field === field || typeof input[selector.field] === "string")
            example[selector.field] = "exact existing text";
        }
        if (definition.name === "insert" || definition.name === "replace")
          example.text = "new text";
        const alternatives =
          field === "targetAt"
            ? " Pass targetAfter or targetBefore alone to insert instead."
            : definition.name === "insert"
              ? " Use before to insert on the other side."
              : "";
        throw new Error(
          `Missing "${field}" for ${definition.name} with a file path in "${descriptor.sourceField}". ` +
            `Read the file and supply "${field}" as exact existing text or an issued selection reference.${alternatives} ` +
            `Example shape: ${definition.name}(${JSON.stringify(example)}). ` +
            `Replace the example text with text from your file, or pass a Read/Search selection as "${descriptor.sourceField}" instead of a file path.`,
        );
      }
      return explicitAnchors;
    })();
    anchorCache.set(field, pending);
    return pending;
  };

  const context: MutationExecutionContext = {
    cwd: invocation.cwd,
    ...(invocation.signal !== undefined && { signal: invocation.signal }),
    sourceDocument: documentFor(sourceFor(definition.source.field)),
    ...(checkSpan !== undefined && {
      checkSpan: ({ source, from, to }) =>
        checkSpan(source, invocation.cwd, documentFor(source), from, to),
    }),
    sourceFor,
    documentFor,
    targetDocument(field): TextChangeDocument {
      if ((definition.source.targets ?? []).every((target) => target.field !== field)) {
        throw new Error(
          `Mutation tool ${definition.name} tried to access undeclared target ${field}`,
        );
      }

      return documentFor(sourceFor(field));
    },
    resolveAnchors,
    async resolveAnchor(field): Promise<TextAnchor> {
      const resolved = await resolveAnchors(field);

      if (resolved.size !== 1) {
        throw new Error(
          `Anchor ${field} selects multiple resources; use an operation that supports a search set.`,
        );
      }

      return requiredValue(resolved.values().next().value);
    },

    selectorNotices,
    resultPresentationFor(source): MutationResultPresentation {
      return [...majorAnchorSources].some((candidate) =>
        sameResource(candidate, source, invocation.cwd),
      )
        ? "major-anchor"
        : "plain";
    },
  };
  bindContextAliases(context, sources.aliases);
  return context;
}

/** Carries selector feedback forward to the committed direct or batched result. */
export function withMutationResultMetadata(
  mutation: TextMutation,
  context: MutationExecutionContext,
): ExecutedTextMutation {
  const noticesByTarget = new Map<string, Map<string, Set<string>>>();
  for (const { source, field, notice } of context.selectorNotices) {
    // Copy can resolve a selector in a source it doesn't edit. Show that notice on its target.
    const target = mutation.edits.has(source) ? source : mutation.edits.keys().next().value;
    if (target === undefined) continue;
    const notices = noticesByTarget.get(target) ?? new Map<string, Set<string>>();
    noticesByTarget.set(target, notices);
    const fields = notices.get(notice) ?? new Set<string>();
    notices.set(notice, fields);
    fields.add(field);
  }
  return {
    ...mutation,
    edits: new Map(
      [...mutation.edits].map(([source, edit]) => {
        const notices = noticesByTarget.get(source);
        if (notices === undefined) return [source, edit];
        const selectorStatuses: MutationDiffStatus[] = [...notices].map(([notice, fields]) => ({
          origin: "pre-edit",
          text: `${notice} from ${[...fields].join(", ")}.`,
        }));
        return [source, { ...edit, selectorStatuses }];
      }),
    ),
    resultPresentations: new Map(
      [...mutation.edits.keys()].map((source) => [source, context.resultPresentationFor(source)]),
    ),
  };
}

const preflightMutationTools = new Set(["replace", "delete", "insert", "copy", "move"]);
/** Resolves independent selectors. Paired ends need the first selector's boundary. */
export async function preflightMutationAnchors(
  definition: TextMutationToolRegistration,
  input: Readonly<Record<string, unknown>>,
  context: TextMutationContext,
): Promise<void> {
  if (!preflightMutationTools.has(definition.name)) {
    return;
  }
  const empty = definition.anchors?.find(({ field }) => input[field] === "");
  if (empty !== undefined) {
    throw new TextMutationInputError(
      "EMPTY_SELECTOR",
      `${definition.name} selector "${empty.field}" is empty. Supply exact existing text or an issued anchor.`,
    );
  }
  const failures: TextMutationAnchorResolutionError[] = [];
  await Promise.all(
    (definition.anchors ?? []).map(async (descriptor) => {
      if (
        (descriptor.pairedEnd &&
          (descriptor.field !== "targetBefore" ||
            input.targetFrom !== undefined ||
            input.targetAfter !== undefined)) ||
        descriptor.field === definition.pair?.[1] ||
        !isMutationAnchorValue(descriptor, input[descriptor.field])
      ) {
        return;
      }
      try {
        await context.resolveAnchors(descriptor.field);
      } catch (error) {
        if (error instanceof TextMutationAnchorResolutionError) {
          failures.push(error);
          return;
        }
        throw error;
      }
    }),
  );
  if (failures.length > 0) {
    throw new TextMutationAnchorAggregateError(failures);
  }
}

function sameResource(left: string, right: string, cwd: string): boolean {
  return resourceIdentity(left, cwd) === resourceIdentity(right, cwd);
}

function resourceIdentity(source: string, cwd: string): string {
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(source)) {
    return source;
  }

  const fileSource = source.startsWith("@") ? source.slice(1) : source;
  return path.resolve(cwd, fileSource);
}

export async function previewTextMutation(
  core: TextEditorCore,
  request: TextMutationPreviewRequest,
): Promise<TextMutationPreviewOutcome> {
  const definition = core.getMutationTools().find((candidate) => candidate.name === request.tool);

  if (definition === undefined) {
    return { kind: "failed", reason: `Unknown mutation tool ${request.tool}` };
  }

  try {
    const sources = await resolveMutationSources(core, definition, request.input, request);
    const semanticHandler = core.getSemanticMutationHandler(definition.name, request.input);
    return await core.previewTexts(
      sources.resources.map((source) => ({
        source,
        read: true,
        ...(semanticHandler === undefined
          ? definition.name === "write" && { allowReadFailure: true }
          : { requireWrite: false }),
      })),
      { cwd: request.cwd, ...(request.signal !== undefined && { signal: request.signal }) },
      async (texts, resolveAnchor) => {
        const mutationContext = createMutationContext(
          definition,
          request.input,
          request,
          sources,
          texts,
          resolveAnchor,
          undefined,
          core.checkSpan,
        );
        await preflightMutationAnchors(definition, request.input, mutationContext);
        if (semanticHandler !== undefined) {
          return { changes: new Map(), result: { edits: new Map() } };
        }
        const mutation = canonicalizeContextEdits(
          await definition.mutate(mutationContext, request.input),
          mutationContext,
        );

        return {
          changes: new Map([...mutation.edits].map(([source, edit]) => [source, edit.changes])),
          result: mutation,
        };
      },
    );
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Executes a mutation, using read history only when neither a source nor an anchor owns it. */
export async function executeTextMutation<TParameters extends TSchema>(
  core: TextEditorCore,
  definition: TextMutationToolRegistration<TParameters>,
  parameters: Static<TParameters>,
  signal: AbortSignal | undefined,
  context: ExtensionContext,
  publishAnchorRenderState?: (field: string, state: ToolCallAnchorRenderState) => void,
  lastResolvedSource?: string,
  checkSnapshot?: TextResourceEditRequest["checkSnapshot"],
  resultTargets?: ResultTargetStore,
): Promise<AgentToolResult<FileMutationBatchResult>> {
  const execution = await executeTextMutationPipeline(
    core,
    definition,
    parameters,
    signal,
    context,
    publishAnchorRenderState,
    lastResolvedSource,
    checkSnapshot,
  );
  const result = await buildToolResult(
    core,
    execution.pipeline,
    execution.source,
    context,
    definition.name,
    allMatchesRetry(definition.name, parameters, resultTargets),
  );
  return execution.pipeline.kind === "completed" && execution.pipeline.state.metadata !== undefined
    ? { ...result, details: { ...result.details, metadata: execution.pipeline.state.metadata } }
    : result;
}

/** Runs configured mutation semantics without creating model-facing presentation. */
export async function executeTextMutationPipeline<TParameters extends TSchema>(
  core: TextEditorCore,
  definition: TextMutationToolRegistration<TParameters>,
  parameters: Static<TParameters>,
  signal: AbortSignal | undefined,
  context: ExtensionContext,
  publishAnchorRenderState?: (field: string, state: ToolCallAnchorRenderState) => void,
  lastResolvedSource?: string,
  checkSnapshot?: TextResourceEditRequest["checkSnapshot"],
): Promise<{ readonly pipeline: TextEditExecutionOutcome; readonly source: string }> {
  const source = mutationSource(definition, parameters);
  const pipeline = await core.executeEdit(
    definition.name,
    {
      cwd: context.cwd,
      input: parameters,
      ...(signal !== undefined && { signal }),
    },
    // Another Pi process may write the file between this edit's read and its write. The write
    // is then refused, and the edit runs again on the current text, anchors included.
    (state) =>
      retryWhenSourceChanged(() => applyTextMutation(state), undefined, state.sourceChangeRetry),
  );

  async function applyTextMutation(
    state: TextPreEditState<Static<TParameters>>,
  ): Promise<TextResourcesEditOutcome<TextMutation>> {
    try {
      if (state.planEdit !== undefined) {
        // Ask the planner on each attempt. It may reuse its plan if the guarded snapshots still fit.
        const plan = await state.planEdit();
        if (
          plan.files.length === 0 ||
          new Set(plan.files.map((file) => file.source)).size !== plan.files.length
        )
          throw new Error("Semantic edit plan must contain distinct source files.");
        const outcome = await core.editTexts(
          plan.files.map((file) => ({
            source: file.source,
            read: true,
            ...(file.mayBeMissing === true && { allowReadFailure: true }),
            ...(file.checkSnapshot !== undefined && { checkSnapshot: file.checkSnapshot }),
          })),
          {
            cwd: state.cwd,
            intent: definition.intent ?? "edit",
            ...(state.signal !== undefined && { signal: state.signal }),
          },
          (texts) => {
            const edits = new Map(
              plan.files.map((file) => {
                const current = texts.get(file.source);
                const changes =
                  current === file.expectedContent
                    ? file.changes
                    : current === undefined
                      ? undefined
                      : file.rebase?.(current);
                if (changes === undefined)
                  throw Object.assign(
                    new Error("A planned file changed before the semantic edit wrote it."),
                    { code: SOURCE_CHANGED },
                  );
                return [file.source, { changes, action: "edited" as const }] as const;
              }),
            );
            return Promise.resolve({
              changes: new Map([...edits].map(([source, edit]) => [source, edit.changes])),
              result: {
                edits,
                snapshots: texts,
                resultPresentations: new Map(
                  plan.files.map((file) => [file.source, "plain" as const]),
                ),
              },
            });
          },
        );
        return await completeTextMutation(outcome, requiredValue(plan.files[0]).source);
      }
      const sources = await resolveMutationSources(
        core,
        definition,
        state.input,
        state,
        lastResolvedSource,
      );
      const semanticHandler = core.getSemanticMutationHandler(definition.name, state.input);
      if (semanticHandler !== undefined) {
        return await core.editTexts(
          sources.resources.map((resourceSource) => ({
            source: resourceSource,
            read: true,
            requireWrite: false,
          })),
          {
            cwd: state.cwd,
            intent: definition.intent ?? "edit",
            ...(state.signal !== undefined && { signal: state.signal }),
          },
          async (texts, resolveAnchor) => {
            for (const target of sources.targets) {
              if (
                target.expectedContent !== undefined &&
                texts.get(target.source) !== target.expectedContent
              ) {
                throw Object.assign(
                  new Error(
                    "The selected source changed before the semantic action. Resolve it again.",
                  ),
                  { code: SOURCE_CHANGED },
                );
              }
            }
            const mutationContext = createMutationContext(
              definition,
              state.input,
              state,
              sources,
              texts,
              resolveAnchor,
              publishAnchorRenderState,
            );
            await preflightMutationAnchors(definition, state.input, mutationContext);
            state.signal?.throwIfAborted();
            reportToolEffect("unknown");
            const semanticAction = await semanticHandler.execute(mutationContext, state.input);
            return {
              changes: new Map(),
              result: withMutationResultMetadata(
                { edits: new Map(), semanticAction },
                mutationContext,
              ),
              resourceEffect: true,
            };
          },
        );
      }
      const outcome = await core.editTexts(
        sources.resources.map((resourceSource) => ({
          source: resourceSource,
          read: true,
          ...(definition.name === "write" && { allowReadFailure: true }),
          ...(checkSnapshot !== undefined && { checkSnapshot }),
        })),
        {
          cwd: state.cwd,
          intent: definition.intent ?? "edit",
          ...(state.signal !== undefined && { signal: state.signal }),
        },
        async (texts, resolveAnchor) => {
          for (const target of sources.targets) {
            if (
              target.expectedContent !== undefined &&
              texts.get(target.source) !== target.expectedContent
            )
              throw Object.assign(
                new Error("The selected source changed before editing. Resolve the symbol again."),
                { code: SOURCE_CHANGED },
              );
          }
          const mutationContext = createMutationContext(
            definition,
            state.input,
            state,
            sources,
            texts,
            resolveAnchor,
            publishAnchorRenderState,
            core.checkSpan,
          );
          await preflightMutationAnchors(definition, state.input, mutationContext);
          const mutation = canonicalizeContextEdits(
            await definition.mutate(mutationContext, state.input),
            mutationContext,
          );
          const executedMutation: ExecutedTextMutation = {
            ...withMutationResultMetadata(mutation, mutationContext),
            snapshots: texts,
            ...(definition.name === "write" && {
              unchangedWrite: {
                source: mutationContext.sourceFor("path"),
                content: mutationContext.sourceDocument.content,
              },
            }),
          };
          return {
            changes: new Map(
              [...mutation.edits].map(([editSource, edit]) => [editSource, edit.changes]),
            ),
            result: executedMutation,
            presentedLines: presentedFinalStateLines([executedMutation]),
          };
        },
      );
      return await completeTextMutation(outcome, mutationSource(definition, state.input));
    } catch (error) {
      return failedResourceEdit(
        mutationSource(definition, state.input),
        "INVALID_REQUEST",
        errorMessage(error),
        error,
      );
    }
  }

  return { pipeline, source };
}

const scriptMutationScope = new AsyncLocalStorage<TextEditCompletion[]>();

/** Capture actual completed effects across a tool or batch, including failed post-edit hooks. */
export async function captureScriptMutation<T>(core: TextEditorCore, action: () => Promise<T>) {
  const completions: TextEditCompletion[] = [];
  const unsubscribe = core.onDidEdit((completion) => {
    if (scriptMutationScope.getStore() === completions) completions.push(completion);
  });
  try {
    const value = await scriptMutationScope.run(completions, action);
    return { kind: "completed" as const, value, completions };
  } catch (error) {
    return { kind: "failed" as const, error, completions };
  } finally {
    unsubscribe();
  }
}
export function mutationSources(
  definition: TextMutationToolRegistration,
  parameters: Readonly<Record<string, unknown>>,
): ReadonlyMap<string, string> {
  const sources = new Map<string, string>();
  const primary = parameters[definition.source.field];

  if (typeof primary !== "string" || primary.length === 0) {
    throw new Error(`${definition.source.field} is required`);
  }

  sources.set(definition.source.field, primary);

  for (const target of definition.source.targets ?? []) {
    const explicit = parameters[target.field];
    const fallback = sources.get(target.fallbackTo);
    const source = typeof explicit === "string" && explicit.length > 0 ? explicit : fallback;

    if (source === undefined) {
      throw new Error(`${target.field} is required`);
    }

    sources.set(target.field, source);
  }

  return sources;
}

type CompletedTextResource = Extract<
  TextResourceEditOutcome<unknown>,
  { readonly kind: "completed" }
>;

/** Count real changes; targets that already had their text are reported separately. */
export function textMutationOperationReceipts(
  operation: string,
  edit: TextMutationEdit,
  before: string,
): readonly MutationOperationReceipt[] {
  // A created empty file is written although its text does not change.
  const changes =
    operation === "write"
      ? edit.changes.length
      : edit.changes.filter((change) => !isAlreadyDone(before, change)).length;
  return changes === 0 ? [] : [{ operation, changes }];
}
function textMutationRawChanges(before: string, changes: TextMutationEdit["changes"]) {
  return applyTextChanges(before, changes)
    .changes.filter((change) => change.removedText !== change.insertedText)
    .map((change, editIndex) => ({
      editIndex,
      fromA: change.fromBefore,
      toA: change.toBefore,
      fromB: change.fromAfter,
      toB: change.toAfter,
      removedText: change.removedText,
      insertedText: change.insertedText,
    }));
}

/**
 * Selects the final lines that a successful result shows with presenter output. Only results of
 * edits that used major anchors (line anchors) show it, as fresh anchors for chaining edits.
 */
export function presentedFinalStateLines(
  mutations: readonly {
    readonly edits: ReadonlyMap<string, TextMutationEdit>;
    readonly resultPresentations: ReadonlyMap<string, MutationResultPresentation>;
  }[],
): TextPresentedLines {
  return ({ source, before, after, postEditContributions }) => {
    if (
      !mutations.some(
        (mutation) =>
          mutation.edits.has(source) && mutation.resultPresentations.get(source) === "major-anchor",
      )
    )
      return [];
    return finalStateLineNumbers({
      before: before.content,
      after: after.content,
      rawChanges: textMutationRawChanges(
        before.content,
        mutations.flatMap((mutation) => mutation.edits.get(source)?.changes ?? []),
      ),
      hints:
        postEditContributions
          .map((contribution) => contribution.data)
          .find(isTextMutationResultContributionData)?.hints ?? [],
    });
  };
}

/** Builds a mutation receipt; peer ranges are supplied only for per-call batch display results. */
export function buildSuccessfulTextMutationResult(
  resource: CompletedTextResource,
  resultSource: string,
  edit: TextMutationEdit,
  diffAfterContent = resource.after.content,
  resultPresentation: MutationResultPresentation = "plain",
  editCount = 1,
  operations: readonly MutationOperationReceipt[] = [],

  diffPeerRanges?: readonly {
    readonly from: number;
    readonly to: number;
    readonly insert: string;
  }[],
): FileMutationResult {
  const before = resource.before.content;
  const finalAfter = resource.after.content;
  const unified = createUnifiedDiff(resultSource, before, diffAfterContent);
  const mutationResultData = resource.postEditContributions
    .map((contribution) => contribution.data)
    .find(isTextMutationResultContributionData);
  const rawChanges = textMutationRawChanges(before, edit.changes);
  const alreadyDone = alreadyDoneTargets(before, edit.changes);

  return new FileMutationResult({
    ...mutationResultData,
    ...(alreadyDone.length > 0 && { alreadyDone }),

    ...(diffPeerRanges === undefined ? {} : { diffPeerRanges }),

    operations,
    diffStatuses: [
      ...(edit.selectorStatuses ?? []),
      ...resource.postEditContributions
        .map((item) => item.data)
        .filter(isDiffStatusContribution)
        .flatMap((item) => item.diffStatuses),
    ],
    formatting: resource.postEditContributions
      .map((item) => item.data)
      .findLast(isFormattingContribution)?.formatting ?? { status: "not-reported" },
    ok: true,
    path: resultSource,
    diffs: [unified.diff],
    files: [{ path: resultSource, action: edit.action }],
    editCount,
    addedLines: unified.stats.added,
    removedLines: unified.stats.removed,
    beforeContentMap: { [resultSource]: before },
    afterContent: finalAfter,
    rawChanges,
    afterDocument: resource.after,

    resultPresentation,
  });
}

/** Aggregate a failed follow-up with text writes that have already completed. */
export function postWriteFailureEffect(error: unknown): "applied" | "unknown" {
  return error !== null &&
    typeof error === "object" &&
    "effect" in error &&
    (error.effect === "applied" || error.effect === "not-applied")
    ? "applied"
    : "unknown";
}
async function completeTextMutation(
  outcome: TextResourcesEditOutcome<TextMutation>,
  source: string,
): Promise<TextResourcesEditOutcome<TextMutation>> {
  if (outcome.kind === "failed" || outcome.result.afterWrite === undefined) {
    return outcome;
  }

  try {
    await outcome.result.afterWrite();
    return outcome;
  } catch (error) {
    return {
      kind: "failed",
      failure: {
        code: "POST_WRITE_FAILED",
        source,
        message: `Post-write action failed for ${source}`,
        cause: error,
      },
      completed: outcome.resources.map((resource) => resource.source),
    };
  }
}

async function buildToolResult(
  core: TextEditorCore,
  pipeline: TextEditExecutionOutcome,
  source: string,
  context: ExtensionContext,
  operation: string,
  retry?: AllMatchesRetry,
): Promise<AgentToolResult<FileMutationBatchResult>> {
  if (pipeline.kind === "failed") {
    return failureToolResult(
      source,
      pipeline.failure.code,
      pipeline.failure.message,
      pipeline.failure.stage === "text-pre-edit" ? "not-applied" : "unknown",
    );
  }

  const outcome = pipeline.state.result;

  if (!isResourcesEditOutcome(outcome)) {
    return failureToolResult(
      source,
      "INVALID_RESULT",
      "Text editor returned an invalid edit result.",
      "unknown",
    );
  }

  if (outcome.kind === "failed") {
    const recovery = await anchorFailureToolResult(core, outcome.failure, context, retry);

    if (recovery !== undefined) {
      return recovery;
    }

    if (operation === "copy" && outcome.failure.code === "WRITE_FAILED") {
      return buildFailedCopyWriteResult(outcome.failure, outcome.completed);
    }
    const safe = outcome.failure.cause instanceof ResourceError ? outcome.failure.cause : undefined;
    const completed =
      outcome.completed.length === 0 ? "" : ` Completed writes: ${outcome.completed.join(", ")}.`;
    const uncertainWrite = hasUnknownMutationEffect(outcome.failure.cause);
    const effect = uncertainWrite
      ? "unknown"
      : outcome.failure.code === "POST_WRITE_FAILED"
        ? postWriteFailureEffect(outcome.failure.cause)
        : outcome.completed.length > 0
          ? "applied"
          : (safe?.effect ?? "not-applied");
    const reason =
      safe === undefined
        ? outcome.failure.message
        : `${safe.code}: ${source}${safe.effect === "unknown" ? "; inspect the resource before retrying" : ""}`;
    const ended =
      outcome.failure.code === "MUTATION_REJECTED" ? reason : `${reason.replace(/[.!?]+$/u, "")}.`;
    const explained = safe === undefined ? ended : withProviderReason(ended, safe);
    const message =
      outcome.failure.code === "MUTATION_REJECTED" ? explained : `${explained}${completed}`;
    return safe === undefined
      ? buildFailedTextMutationResult(core, { ...outcome.failure, message }, context, effect)
      : failureToolResult(
          source,
          safe.code,
          message,
          effect,
          outcome.failure.rollback,
          outcome.failure.code,
          false,
          resourceErrorMetadataOf(safe),
        );
  }

  const mutation = outcome.result as ExecutedTextMutation;
  if (mutation.semanticAction !== undefined) return semanticActionResult(mutation.semanticAction);
  if (operation === "write" && outcome.resources.length === 0 && mutation.unchangedWrite) {
    const { source: unchangedSource, content } = mutation.unchangedWrite;
    return {
      content: [
        {
          type: "text",
          text: `File already matches the supplied content. Nothing was written.\nPost-edit processing was skipped.\n\n${unchangedSource}`,
        },
      ],
      details: {
        effect: "not-applied",
        results: [
          new FileMutationResult({
            ok: true,
            path: unchangedSource,
            afterContent: content,
            rawChanges: [],
          }),
        ],
      },
    };
  }
  if (
    outcome.resources.length === 0 &&
    mutation.snapshots !== undefined &&
    isAlreadyDoneMutation(mutation, mutation.snapshots)
  )
    return alreadyDoneToolResult([mutation], mutation.snapshots);
  const results = outcome.resources.flatMap((resource) => {
    const resultSource = resource.source;
    const edit = mutation.edits.get(resultSource);
    return edit === undefined
      ? []
      : [
          buildSuccessfulTextMutationResult(
            resource,
            resultSource,
            edit,
            undefined,
            mutation.resultPresentations.get(resultSource) ?? "plain",

            1,
            textMutationOperationReceipts(operation, edit, resource.before.content),
          ),
        ];
  });

  // A source whose every target already had its text is not written but is still reported.
  const untouched = [...mutation.edits].flatMap(([editSource, edit]) => {
    const content = mutation.snapshots?.get(editSource);
    if (
      content === undefined ||
      outcome.resources.some((resource) => resource.source === editSource)
    )
      return [];
    const result = alreadyDoneFileResult(editSource, content, edit.changes);
    return result === undefined ? [] : [result];
  });
  const presented = [...results, ...untouched].map((result) =>
    withPipelineStatuses(result, pipeline.state.metadata),
  );
  return {
    content: [new FileMutationAgentResult(presented).toTextContent()],
    details: { results: presented },
  };
}

function withPipelineStatuses(result: FileMutationResult, metadata: unknown): FileMutationResult {
  if (!isDiffStatusContribution(metadata)) return result;
  return new FileMutationResult({
    ...result.data,
    diffStatuses: [
      ...(result.data.diffStatuses ?? []),
      ...metadata.diffStatuses.map((status) => ({ ...status, origin: "pre-edit" as const })),
    ],
  });
}
async function resolveAnchorRecovery(error: TextMutationAnchorResolutionError) {
  if (error.resolution.recovery === undefined) await error.resolution.refreshRecovery();
  return error.resolution.recovery;
}

interface AllMatchesRetry {
  readonly store: ResultTargetStore;
  readonly field: "at" | "after" | "before";
}

/** Only selectors that edit each range independently can use an entire match set. */
export function allMatchesRetry(
  operation: string,
  input: Readonly<Record<string, unknown>>,
  store?: ResultTargetStore,
): AllMatchesRetry | undefined {
  if (store === undefined) return undefined;
  if (operation === "insert") {
    if (input.after !== undefined && input.before !== undefined) return undefined;
    return { store, field: input.before === undefined ? "after" : "before" };
  }
  if (
    (operation === "replace" || operation === "delete") &&
    sourceSelectors.slice(1).every((field) => input[field] === undefined)
  )
    return { store, field: "at" };
  return undefined;
}

async function anchorFailureToolResult(
  core: TextEditorCore,
  failure: TextResourceEditFailure,
  context: ExtensionContext,
  retry?: AllMatchesRetry,
): Promise<AgentToolResult<FileMutationBatchResult> | undefined> {
  if (failure.cause instanceof TextMutationAnchorAggregateError) {
    const failures = failure.cause.failures;
    const recovered = await Promise.all(
      failures.map((cause) =>
        anchorFailureToolResult(
          core,
          { ...failure, source: cause.source, cause },
          context,
          failures.length === 1 ? retry : undefined,
        ),
      ),
    );
    const results: FileMutationResult[] = [];
    const anchorRecoveries: NonNullable<FileMutationBatchResult["anchorRecoveries"]>[number][] = [];
    const messages: string[] = [];
    for (const item of recovered) {
      if (item === undefined) {
        continue;
      }
      results.push(...(item.details.results ?? []));
      anchorRecoveries.push(...(item.details.anchorRecoveries ?? []));
      for (const block of item.content) {
        if (block.type === "text") {
          messages.push(block.text);
        }
      }
    }
    if (results.length === 0) {
      return undefined;
    }
    return {
      content: [{ type: "text", text: messages.join("\n\n") }],
      details: {
        results,
        anchorRecoveries,
        effect: "not-applied",
      },
    };
  }
  if (!(failure.cause instanceof TextMutationAnchorResolutionError)) {
    return undefined;
  }

  const contextual = failure.cause;
  const resolution = contextual.resolution;
  const showRecovery = contextual.anchor.length <= MAX_ANCHOR_EXCERPT_LENGTH;
  const canOfferAll =
    retry?.field === contextual.field && resolution.rejection?.code === "ambiguous";
  const ambiguous = resolution.rejection?.code === "ambiguous";
  const recovery =
    showRecovery || canOfferAll || ambiguous
      ? await resolveAnchorRecovery(contextual).catch(() => {
          context.signal?.throwIfAborted();
          return undefined;
        })
      : undefined;

  const snapshot = resolution.snapshot();
  const recoveryContext =
    recovery?.kind === "candidates" && snapshot !== undefined
      ? await anchorCandidateContext(core, context, {
          field: contextual.field,
          source: snapshot.source,
          content: snapshot.content,
          ...(snapshot.endAfter !== undefined && { minimumOffset: snapshot.endAfter }),
          ...(snapshot.scope !== undefined && { scope: snapshot.scope }),
          candidates: recovery.candidates.map(({ range }) => range),
          total: recovery.total,
        })
      : undefined;

  const allMatches = canOfferAll ? resolution.allMatchesTarget() : undefined;
  const offer: AllMatchesOffer | undefined =
    allMatches === undefined || retry === undefined
      ? undefined
      : {
          count: allMatches.ranges.length,
          reference: retry.store.registerAllMatchesReference(allMatches, context.cwd),
          field: retry.field,
        };
  const reason =
    offer === undefined
      ? resolution.message
      : `${resolution.message.replace(/[.!?]+$/u, "")}. To change all ${offer.count} matches, pass ${offer.reference} as ${offer.field}.`;
  const result = new FileMutationResult({
    ok: false,
    path: contextual.source,
    errors: [
      {
        path: contextual.source,
        code: resolution.rejection?.code ?? failure.code,
        reason,
        ...(resolution.rejection?.searchHighlightRetry !== undefined && {
          searchHighlightFallback: true,
        }),
      },
    ],
  });
  const rejectionCode = resolution.rejection?.code;
  const content =
    rejectionCode === "stale"
      ? formatStaleAnchorMessage(
          {
            guardId: "stale-anchor",
            effect: "not-applied",
            toolName: contextual.toolName,
            field: contextual.field,
            path: contextual.source,
            anchor: contextual.anchor,
            ...(recoveryContext !== undefined && { context: recoveryContext }),
          } satisfies StaleAnchorMessageDetails,
          resolution.message,
        )
      : formatRejectedAnchorMessage(contextual, rejectionCode, reason, recoveryContext, offer);

  return {
    content: [{ type: "text", text: content }],
    details: {
      results: [result],
      effect: "not-applied",
      anchorRecovery: true,
      ...(recovery?.kind === "candidates" && {
        anchorRecoveries: [
          {
            field: contextual.field,
            path: contextual.source,
            anchor: contextual.anchor,
            total: recovery.total,
            candidates: recovery.candidates,
          },
        ],
      }),
    } as FileMutationBatchResult,
  };
}

/** A reference that selects every match of an ambiguous literal, and where to pass it. */
interface AllMatchesOffer {
  readonly count: number;
  readonly reference: string;
  readonly field: AllMatchesRetry["field"];
}

async function anchorCandidateContext(
  core: TextEditorCore,
  context: ExtensionContext,
  options: AnchorCandidates,
): Promise<string | undefined> {
  const presented = presentAnchorCandidates(options, core.recoveryContextLines());
  if (presented === undefined) return undefined;
  // Keep Read's guarded range history for the windows shown, but never use a later read
  // as the display snapshot for a refusal.
  await Promise.all(
    presented.windows.map(async (window) => {
      try {
        await readTextAnchorRecovery(
          core,
          { path: options.source, ...window },
          {
            cwd: context.cwd,
            ...(context.signal !== undefined && { signal: context.signal }),
          },
        );
      } catch {
        context.signal?.throwIfAborted();
      }
    }),
  );
  return presented.text;
}

function formatRejectedAnchorMessage(
  failure: TextMutationAnchorResolutionError,
  code: TextAnchorRejection["code"] | undefined,
  reason: string,
  recoveryContext: string | undefined,
  offer?: AllMatchesOffer,
): string {
  const next =
    recoveryContext === undefined
      ? "No candidates to show. Use Read or Search to find a current anchor, or retry with unique exact text."
      : `\n\n${recoveryContext}`;
  if (offer !== undefined) {
    // The all-matches step leads: it is the step an agent asked to change every match needs.
    return (
      `[SYSTEM] ${failure.toolName} blocked: ${quoteAnchorExcerpt(failure.anchor)} matches ${offer.count} times in "${failure.source}". ` +
      `To change all of them, pass ${offer.reference} as ${offer.field}.${recoveryContext === undefined ? " " : ""}${next}`
    );
  }
  const state =
    code === "ambiguous"
      ? "is ambiguous"
      : code === "before-start"
        ? "has no match after the start selector"
        : code === "missing"
          ? "was not found"
          : code === "invalid" || code === "search-token-selection" || code === "search-word-hint"
            ? "was rejected"
            : "could not be resolved";
  const subject = `[SYSTEM] ${failure.toolName} blocked: ${failure.field === "anchor" ? "anchor" : `${failure.field} anchor`} ${quoteAnchorExcerpt(failure.anchor)} ${state} in "${failure.source}"`;
  // Reference failures carry resolver-specific guidance; there is no single source snapshot.
  if (
    failure.resolution instanceof TextAnchorResourceResolutionError &&
    recoveryContext === undefined
  )
    return `${subject}: ${reason}`;
  const punctuated = /[.!?]$/u.test(reason) ? reason : `${reason}.`;
  return `${subject}: ${punctuated}${recoveryContext === undefined ? " " : ""}${next}`;
}

export async function buildFailedTextMutationResult(
  core: TextEditorCore,
  failure: TextResourceEditFailure,
  context: ExtensionContext,
  effect: "applied" | "not-applied" | "unknown" = "not-applied",
  retry?: AllMatchesRetry,
): Promise<AgentToolResult<FileMutationBatchResult>> {
  if (failure.cause instanceof TextMutationInputError) {
    const inputError = failure.cause;
    let message = failure.message;
    if (inputError instanceof TextMutationAnchorCandidatesError && effect === "not-applied") {
      const candidates = await anchorCandidateContext(core, context, inputError.candidates);
      message +=
        candidates === undefined
          ? " No candidates to show. Use Read or Search to find a later match."
          : `\n\n${candidates}`;
    }
    return failureToolResult(failure.source, inputError.code, message, effect, failure.rollback);
  }
  if (failure.rollback !== undefined) {
    return failureToolResult(
      failure.source,
      failure.code,
      failure.message,
      failure.rollback.failed.length === 0 && failure.rollback.originallyMissing.length === 0
        ? "not-applied"
        : "unknown",
      failure.rollback,
    );
  }
  return effect === "not-applied"
    ? ((await anchorFailureToolResult(core, failure, context, retry)) ??
        failureToolResult(failure.source, failure.code, failure.message, effect, failure.rollback))
    : failureToolResult(failure.source, failure.code, failure.message, effect, failure.rollback);
}

/** Report Copy rollback evidence without claiming that an unverified destination is unchanged. */
export function buildFailedCopyWriteResult(
  failure: TextResourceEditFailure,
  unrestoredSources: readonly string[],
): AgentToolResult<FileMutationBatchResult> {
  const uncertainWrite = hasUnknownMutationEffect(failure.cause);
  const rollbackFailed =
    uncertainWrite ||
    (failure.rollback === undefined
      ? unrestoredSources.length > 0
      : failure.rollback.failed.length > 0 || failure.rollback.originallyMissing.length > 0);
  const effect = rollbackFailed ? "unknown" : "not-applied";
  const result = new FileMutationResult({
    ok: false,
    path: failure.source,
    errors: [{ path: failure.source, code: failure.code, reason: failure.message }],
    fileChangedStatement: uncertainWrite
      ? "Copy failed, and its effects are unknown. Read the affected destinations before retrying."
      : rollbackFailed
        ? "Rollback failed. Read the listed destinations before retrying."
        : "Copy failed. Destination changes were rolled back.",
  });
  return {
    content: [new FileMutationAgentResult(result).toTextContent()],
    details: {
      results: [result],
      effect,
      metadata: { copyRollback: rollbackFailed ? "failed" : "restored" },
    },
  };
}
function hasUnknownMutationEffect(error: unknown): boolean {
  return (
    error !== null && typeof error === "object" && "effect" in error && error.effect === "unknown"
  );
}
function declaredMutationEffect(error: unknown): "applied" | "not-applied" | "unknown" {
  if (
    error !== null &&
    typeof error === "object" &&
    "effect" in error &&
    (error.effect === "applied" || error.effect === "not-applied" || error.effect === "unknown")
  )
    return error.effect;
  return "unknown";
}
/**
 * The tool result of a semantic or direct action: its summary, then any images it returned for the model.
 * Image data stays out of details, which carry only the receipt and the script value.
 */
function semanticActionResult(
  action: TextSemanticMutationResult,
): AgentToolResult<FileMutationBatchResult> {
  return {
    content: [{ type: "text", text: action.summary }, ...(action.images ?? [])],
    details: {
      results: [],
      metadata: {
        semanticAction: {
          ...action.data,
          source: action.source,
          ...(action.script !== undefined && { script: action.script }),
        },
      },
    },
  };
}
/** Write the images named by Write `image`; returns undefined when the call writes text. */
async function writeImageContent(
  core: TextEditorCore,
  store: ResultImageStore | undefined,
  input: Readonly<Record<string, unknown>>,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<FileMutationBatchResult> | undefined> {
  const target = typeof input.path === "string" ? input.path : "";
  try {
    const files = await planImageWrite(input.path, input.image, input.content, store, cwd);
    if (files === undefined) return undefined;
    await core.enqueueFileOperation(
      () => core.writeFiles(files, { cwd, ...(signal !== undefined && { signal }) }),
      signal,
      { cwd, sources: files.map((file) => file.source) },
    );
    return imageWriteResult(files);
  } catch (error) {
    signal?.throwIfAborted();
    const declared = error !== null && typeof error === "object";
    return failureToolResult(
      target,
      declared && "code" in error ? String(error.code) : "IMAGE_WRITE_FAILED",
      errorMessage(error),
      // Only the write step marks its effect; earlier failures changed nothing.
      declared && "effect" in error ? declaredMutationEffect(error) : "not-applied",
    );
  }
}
function failureToolResult(
  source: string,
  code: string,
  reason: string,
  effect: "not-applied" | "applied" | "unknown",
  rollback?: TextResourceEditFailure["rollback"],
  stage?: string,
  copyExecutionFailure = false,
  metadata?: ResourceErrorMetadata,
): { content: [{ type: "text"; text: string }]; details: FileMutationBatchResult } {
  const uncertain =
    effect === "unknown" ||
    (rollback !== undefined &&
      (rollback.failed.length > 0 || rollback.originallyMissing.length > 0));
  const fileChangedStatement =
    rollback === undefined
      ? effect === "applied"
        ? "The edit was saved, but a post-write step failed. Run Read/Search before editing this resource again."
        : effect === "unknown"
          ? "The operation failed, and its effects are unknown. Read the affected resources before retrying."
          : code === "MUTATION_REJECTED"
            ? undefined
            : "No file was changed."
      : effect === "unknown" &&
          rollback.failed.length === 0 &&
          rollback.originallyMissing.length === 0
        ? "Confirmed peer writes were rolled back, but another write has unknown effects. Read the affected resources before retrying."
        : rollback.originallyMissing.length > 0
          ? "The file may now exist. Read the path before retrying."
          : uncertain
            ? `Rollback failed for ${rollback.failed.join(", ")}. Current contents are unknown. Run Read/Search before editing these resources again.`
            : "Attempted writes were rolled back.";
  const result = new FileMutationResult({
    ok: false,
    path: source,
    errors: [
      {
        path: source,
        code,
        reason,
        ...(stage === undefined ? {} : { stage }),
        ...(metadata === undefined ? {} : { metadata }),
      },
    ],
    ...(fileChangedStatement === undefined
      ? {}
      : {
          fileChangedStatement:
            fileChangedStatement +
            (rollback !== undefined && rollback.restored.length > 0
              ? `\nRolled back: ${rollback.restored.join(", ")}.`
              : ""),
        }),
    ...(rollback !== undefined && {
      rollback: {
        restoredSources: rollback.restored,
        failedSources: [...new Set([...rollback.failed, ...rollback.originallyMissing])],
      },
    }),
    ...(copyExecutionFailure && {
      fileChangedStatement:
        "Copy failed. Its effects are uncertain. Read the affected destinations before retrying.",
    }),
  });

  return {
    content: [new FileMutationAgentResult(result).toTextContent()],
    details: {
      results: [result],
      effect: rollback === undefined ? effect : uncertain ? "unknown" : "not-applied",
      ...(rollback === undefined
        ? {}
        : { metadata: { rollback: uncertain ? "uncertain" : "restored" } }),
      ...(copyExecutionFailure && { metadata: { copyExecution: "uncertain" } }),
    },
  };
}

function failedResourceEdit(
  source: string,
  code: TextResourceEditFailure["code"],
  message: string,
  cause?: unknown,
): TextResourcesEditOutcome<never> {
  return {
    kind: "failed",
    failure: { code, source, message, ...(cause !== undefined && { cause }) },
    completed: [],
  };
}

function isResourcesEditOutcome(value: unknown): value is TextResourcesEditOutcome<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    ((value as { kind?: unknown }).kind === "completed" ||
      (value as { kind?: unknown }).kind === "failed")
  );
}

function asMutationParameters<TParameters extends TSchema>(value: unknown): Static<TParameters> {
  // oxlint-disable-next-line typescript/no-unsafe-return -- TypeBox resolves only concrete tool schemas.
  return value as Static<TParameters>;
}

function resultInputFailureCode(error: unknown): string {
  if (error instanceof ResourceError && error.code === "NO_EDITABLE_TEXT") return error.code;
  return (error as { code?: unknown } | null | undefined)?.code === "UNSAFE_TOKEN_SELECTION"
    ? "UNSAFE_TOKEN_SELECTION"
    : "RESULT_INPUT_REJECTED";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
