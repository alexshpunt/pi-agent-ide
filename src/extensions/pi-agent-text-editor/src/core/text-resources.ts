import {
  isAgentContent,
  isResourceResolutionAttempt,
  reportToolEffect,
  resourceAccesses,
  ResourceError,
  type Resource,
  type ResourceResolver,
  type ResourceResolverContext,
} from "pi-agent-resource";
import { requiredValue } from "pi-agent-invariant";
import { createTextDocument, type TextDocument } from "pi-agent-text";

import type {
  TextEditCompletion,
  TextEditCompletionListener,
  TextEditIntent,
} from "#src/api/edit-completion.ts";
import type {
  TextMutationGuardContext,
  TextMutationGuardRegistration,
  TextMutationPlan,
} from "#src/api/mutation-guard.ts";
import type {
  TextPostEditContribution,
  TextPostEditHandlerRegistration,
  TextPostEditTransaction,
} from "#src/api/post-edit.ts";
import { changesBetween } from "#src/core/changes-between.ts";
import { collectPostEditNotifications, deferPostEdit } from "#src/core/post-edit-scope.ts";
import { currentTextEditOrigin, currentTextEditToolCallId } from "#src/core/text-edit-origin.ts";

export interface RegisteredResolver {
  readonly resolver: ResourceResolver;
  readonly priority: number;
  readonly order: number;
}

/** What the editor read before it asks the operation for the new texts. */
export interface TextResourceSnapshot {
  readonly source: string;
  readonly resolvedBy: string;
  readonly existed: boolean;
  readonly content: string;
}

/** The new text for each requested source to change, or the reason to change nothing. */
export type TextResourcesDecision =
  | { readonly texts: ReadonlyMap<string, string> }
  | { readonly refused: { readonly source: string; readonly reason: string } };

export type TextResourcesOperation = (
  snapshots: ReadonlyMap<string, TextResourceSnapshot>,
) => TextResourcesDecision | Promise<TextResourcesDecision>;

export interface TextResourcesEditContext extends ResourceResolverContext {
  readonly intent?: TextEditIntent;
}

export interface SavedTextResource {
  readonly source: string;
  readonly resolvedBy: string;
  readonly existed: boolean;
  readonly before: TextDocument;
  readonly after: TextDocument;
  readonly postEditContributions: readonly TextPostEditContribution[];
}

export interface TextResourceEditFailure {
  readonly code:
    | "CONFLICT"
    | "INVALID_REQUEST"
    | "SOURCE_CHANGED"
    | "INVALID_RESOLVER_RESULT"
    | "INVALID_RESOURCE_CONTENT"
    | "INVALID_WRITE_CONTENT"
    | "PLUGIN_FAILED"
    | "MUTATION_REJECTED"
    | "NO_RESOLVER"
    | "POST_WRITE_FAILED"
    | "READ_FAILED"
    | "RESOLVE_FAILED"
    | "UNSUPPORTED_CAPABILITY"
    | "UNSUPPORTED_CONTENT"
    | "WRITE_FAILED";
  readonly source: string;
  readonly resolverId?: string;
  readonly message: string;
  readonly cause?: unknown;
  /** Failed restoration and prior absence prevent a confirmed unchanged-resource claim. */
  readonly rollback?: {
    readonly failed: readonly string[];
    readonly originallyMissing: readonly string[];
    /** Existing resources whose restoration write succeeded. */
    readonly restored: readonly string[];
  };
}

export type TextResourcesEditOutcome =
  | { readonly kind: "completed"; readonly resources: readonly SavedTextResource[] }
  | {
      readonly kind: "failed";
      readonly failure: TextResourceEditFailure;
      readonly completed: readonly string[];
    };

interface PreparedTextResource {
  readonly requestedSource: string;
  readonly resource: Resource;
  readonly resolverId: string;
  readonly existed: boolean;
  readonly before: TextDocument;
}

/** Reads all files, lets the operation decide, and then writes all of them or none. */
export async function editTextResources(
  requested: readonly string[],
  context: TextResourcesEditContext,
  resolvers: readonly RegisteredResolver[],
  postEditHandlers: readonly TextPostEditHandlerRegistration[],
  editCompletionListeners: readonly TextEditCompletionListener[],
  mutationGuards: readonly TextMutationGuardRegistration[],
  operation: TextResourcesOperation,
): Promise<TextResourcesEditOutcome> {
  const sources = [...new Set(requested)];
  const prepared = new Map<string, PreparedTextResource>();

  // Settle every read before releasing the transaction's resource reservations.
  const reads = await Promise.allSettled(
    sources.map((source) => prepareTextResource(source, context, resolvers)),
  );
  for (const [index, read] of reads.entries()) {
    if (read.status === "rejected") throw read.reason;
    const source = requiredValue(sources[index]);
    const outcome = read.value;
    if ("failure" in outcome) {
      return { kind: "failed", failure: outcome.failure, completed: [] };
    }
    prepared.set(source, outcome);
  }

  const decision = await operation(
    new Map(
      [...prepared].map(([source, { resource, resolverId, existed, before }]) => [
        source,
        { source: resource.source, resolvedBy: resolverId, existed, content: before.content },
      ]),
    ),
  );
  if ("refused" in decision) {
    const { source, reason } = decision.refused;
    return {
      kind: "failed",
      failure: { code: "CONFLICT", source, message: reason },
      completed: [],
    };
  }
  const texts = decision.texts;
  if (texts.size === 0) return { kind: "completed", resources: [] };

  if (texts.size > 1) {
    const identities = await Promise.all(
      [...texts.keys()].map(async (source) => ({
        source,
        accesses: await resourceAccesses(
          requiredValue(prepared.get(source)).resource.source,
          context.cwd,
          "write",
        ),
      })),
    );
    const owners = new Map<string, string>();
    for (const { source, accesses } of identities) {
      for (const { resource } of accesses) {
        const owner = owners.get(resource);
        if (owner !== undefined && owner !== source) {
          return {
            kind: "failed",
            failure: {
              code: "MUTATION_REJECTED",
              source,
              message: `Sources ${owner} and ${source} alias the same resource; use one source name for its edits.`,
            },
            completed: [],
          };
        }
        owners.set(resource, source);
      }
    }
  }
  // Undefined when the file already has the text.
  const newTextOf = (source: string): string | undefined => {
    const { existed, before } = requiredValue(prepared.get(source));
    const text = texts.get(source);
    return existed && text === before.content ? undefined : text;
  };
  const plan: TextMutationPlan = {
    resources: sources.flatMap((source) => {
      const { resource, existed, before } = requiredValue(prepared.get(source));
      const text = newTextOf(source);
      if (text === undefined) return [];
      return [
        {
          source: resource.source,
          existed,
          before,
          after: createTextDocument(resource.source, text),
          changes: changesBetween(before.content, text),
        },
      ];
    }),
  };

  for (const registration of mutationGuards) {
    let outcome;

    try {
      outcome = await registration.guard(plan, mutationContext(context, context.intent));
    } catch (error) {
      return {
        kind: "failed",
        failure: {
          code: "PLUGIN_FAILED",
          source: sources[0] ?? "",
          message: `Mutation guard ${registration.id} failed`,
          cause: error,
        },
        completed: [],
      };
    }

    if (outcome.kind === "rejected") {
      return {
        kind: "failed",
        failure: {
          code: "MUTATION_REJECTED",
          source: plan.resources[0]?.source ?? sources[0] ?? "",
          message: outcome.rejection.message,
        },
        completed: [],
      };
    }
  }

  // A guard may finish after cancellation; reject before the first write.
  // An async policy can yield to an external writer. Recheck every prepared read
  // before any publication; this is not an atomic lock against later writers.
  if (mutationGuards.length > 0) {
    for (const source of sources) {
      const item = requiredValue(prepared.get(source));
      const current = await prepareTextResource(source, context, resolvers);
      if ("failure" in current) return { kind: "failed", failure: current.failure, completed: [] };
      if (
        current.resource.source !== item.resource.source ||
        current.existed !== item.existed ||
        current.before.content !== item.before.content
      ) {
        return {
          kind: "failed",
          failure: {
            code: "CONFLICT",
            source,
            message: `Resource changed during its mutation guard: ${source}`,
          },
          completed: [],
        };
      }
    }
  }
  context.signal?.throwIfAborted();
  const written = sources.filter((source) => newTextOf(source) !== undefined);
  if (written.length > 0) reportToolEffect("unknown");
  const writes = await Promise.allSettled(
    written.map(async (source) => {
      const item = requiredValue(prepared.get(source));
      const text = requiredValue(newTextOf(source));
      await requiredValue(item.resource.write)(
        [{ type: "text", text }],
        context.signal === undefined ? {} : { signal: context.signal },
      );
    }),
  );
  const writeEffect = (index: number): unknown => {
    const result = writes[index];
    const error: unknown = result?.status === "rejected" ? result.reason : undefined;
    return error !== null && typeof error === "object" && "effect" in error
      ? error.effect
      : undefined;
  };
  // One uncertain peer makes the batch uncertain even if another write was safely refused.
  const uncertainIndex = writes.findIndex((_, index) => writeEffect(index) === "unknown");
  const failedIndex =
    uncertainIndex === -1
      ? writes.findIndex((result) => result.status === "rejected")
      : uncertainIndex;
  if (failedIndex !== -1) {
    const source = requiredValue(written[failedIndex]);
    const item = requiredValue(prepared.get(source));
    const failure = requiredValue(writes[failedIndex]);
    const rollbackFailures: string[] = [];
    // A refusal or lost acknowledgement never authorizes compensation of that source.
    const uncertainSources = written.filter((_, index) => writeEffect(index) === "unknown");
    const rollbackSources = written.filter((_, index) => {
      const effect = writeEffect(index);
      return effect !== "not-applied" && effect !== "unknown";
    });
    for (const writtenSource of [...rollbackSources].reverse()) {
      const writtenItem = requiredValue(prepared.get(writtenSource));
      try {
        await requiredValue(writtenItem.resource.write)(
          [{ type: "text", text: writtenItem.before.content }],
          {},
        );
      } catch {
        rollbackFailures.push(writtenSource);
      }
    }
    const cause: unknown = failure.status === "rejected" ? failure.reason : undefined;
    const originallyMissing = [...rollbackSources, ...uncertainSources].filter(
      (writtenSource) => !requiredValue(prepared.get(writtenSource)).existed,
    );
    return {
      kind: "failed",
      failure: {
        code: "WRITE_FAILED",
        source,
        resolverId: item.resolverId,
        message: `Unable to write ${source}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
        ...(rollbackSources.length === 0
          ? {}
          : {
              rollback: {
                failed: rollbackFailures,
                originallyMissing,
                restored: written.filter(
                  (source) =>
                    !rollbackFailures.includes(source) && !originallyMissing.includes(source),
                ),
              },
            }),
      },
      completed: [],
    };
  }
  if (written.length > 0) reportToolEffect("applied");
  const outcomes: SavedTextResource[] = [];

  let finalizingSource = written[0] ?? sources[0] ?? "";
  try {
    await collectPostEditNotifications(async () => {
      for (const source of written) {
        finalizingSource = source;
        const text = requiredValue(newTextOf(source));
        const item = requiredValue(prepared.get(source));
        outcomes.push(
          await finalizeTextResource({
            requestedSource: item.requestedSource,
            resource: item.resource,
            resolvedBy: item.resolverId,
            existed: item.existed,
            before: item.before,
            requestedText: text,
            context,
            postEditHandlers,
            editCompletionListeners,
          }),
        );
      }
    });
  } catch (error) {
    return {
      kind: "failed",
      failure: {
        code: "POST_WRITE_FAILED",
        source: finalizingSource,
        message: error instanceof Error ? error.message : String(error),
        cause: error,
      },
      completed: written,
    };
  }
  return { kind: "completed", resources: outcomes };
}

function mutationContext(
  context: TextResourcesEditContext,
  intent: TextMutationGuardContext["intent"],
): TextMutationGuardContext {
  const toolCallId = currentTextEditToolCallId();
  return { ...context, intent, ...(toolCallId === undefined ? {} : { toolCallId }) };
}

function readFailureMessage(source: string, error: unknown): string {
  return `Unable to read ${source}: ${error instanceof Error ? error.message : String(error)}`;
}

async function prepareTextResource(
  source: string,
  context: ResourceResolverContext,
  resolvers: readonly RegisteredResolver[],
): Promise<PreparedTextResource | { readonly failure: TextResourceEditFailure }> {
  for (const { resolver } of resolvers) {
    let attempt: unknown;

    try {
      attempt = await resolver.tryResolve(source, context);
    } catch (error) {
      return {
        failure: {
          code: "RESOLVE_FAILED",
          source,
          resolverId: resolver.id,
          message: readFailureMessage(source, error),
          cause: error,
        },
      };
    }

    if (!isResourceResolutionAttempt(attempt)) {
      return {
        failure: {
          code: "INVALID_RESOLVER_RESULT",
          source,
          resolverId: resolver.id,
          message: `Resolver ${resolver.id} returned an invalid result`,
          cause: attempt,
        },
      };
    }

    if (attempt.kind === "not-handled") {
      continue;
    }

    if (attempt.kind === "failed") {
      return {
        failure: {
          code: "RESOLVE_FAILED",
          source,
          resolverId: resolver.id,
          message: readFailureMessage(source, attempt.error),
          cause: attempt.error,
        },
      };
    }

    if (attempt.resource.write === undefined || attempt.resource.read === undefined) {
      return {
        failure: {
          code: "UNSUPPORTED_CAPABILITY",
          source: attempt.resource.source,
          resolverId: resolver.id,
          message: `Resource ${attempt.resource.source} does not support text editing`,
        },
      };
    }

    let isExisted = true;

    let content: unknown;

    try {
      content = await requiredValue(attempt.resource.read)(
        context.signal === undefined ? {} : { signal: context.signal },
      );
    } catch (error) {
      // Only absence authorizes creating a file. Permission or transport errors are not absence.
      const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
      if (!missing) {
        return {
          failure: {
            code: "READ_FAILED",
            source: attempt.resource.source,
            resolverId: resolver.id,
            message: readFailureMessage(attempt.resource.source, error),
            cause: error,
          },
        };
      }

      isExisted = false;
      content = [{ type: "text", text: "" }];
    }

    if (!isAgentContent(content) || content.length !== 1 || content[0].type !== "text") {
      return {
        failure: {
          code: "UNSUPPORTED_CONTENT",
          source: attempt.resource.source,
          resolverId: resolver.id,
          message: `Resource ${attempt.resource.source} is not editable text`,
          cause: content,
        },
      };
    }

    const text = content[0].text;

    const before = createTextDocument(attempt.resource.source, text);
    return {
      requestedSource: source,
      resource: attempt.resource,
      resolverId: resolver.id,
      existed: isExisted,
      before,
    };
  }

  return { failure: { code: "NO_RESOLVER", source, message: `No resolver handled ${source}` } };
}

interface FinalizeTextResourceRequest {
  readonly parentToolCallId?: string;
  readonly toolCallId?: string;
  readonly postProcessingFinal?: boolean;
  readonly savedText?: string;
  readonly requestedSource: string;
  readonly resource: Resource;
  readonly resolvedBy: string;
  readonly existed: boolean;
  readonly before: TextDocument;
  readonly requestedText: string;
  readonly context: ResourceResolverContext & { readonly intent?: TextEditIntent };
  readonly postEditHandlers: readonly TextPostEditHandlerRegistration[];
  readonly editCompletionListeners: readonly TextEditCompletionListener[];
}

async function readSavedText(
  resource: Resource,
  context: ResourceResolverContext,
): Promise<string | undefined> {
  try {
    const content = await requiredValue(resource.read)(
      context.signal === undefined ? {} : { signal: context.signal },
    );
    if (isAgentContent(content) && content.length === 1 && content[0].type === "text")
      return content[0].text;
    throw new ResourceError("INVALID_RESOURCE_READBACK", resource.source, "applied");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    if (error instanceof ResourceError) {
      if (error.effect === "applied") throw error;
      throw new ResourceError(error.code, resource.source, "applied", { cause: error });
    }
    throw new ResourceError("RESOURCE_READBACK_FAILED", resource.source, "applied");
  }
}
async function finalizeTextResource(
  request: FinalizeTextResourceRequest,
): Promise<SavedTextResource> {
  const skipPostEdit = request.resource.skipPostEdit === true;
  const currentText =
    !skipPostEdit && request.resource.read
      ? await readSavedText(request.resource, request.context)
      : request.requestedText;
  // A later command can remove the file. The edit was saved, and there is nothing to format.
  const removed = currentText === undefined;
  const savedText = currentText ?? request.savedText ?? request.requestedText;
  // Another process wrote the file after this edit and before its deferred post-processing.
  // The edit is saved and that writer saw it; formatting the newer text is not this edit's job.
  const overwritten =
    !skipPostEdit &&
    request.postProcessingFinal === true &&
    !request.context.signal?.aborted &&
    savedText !== (request.savedText ?? request.requestedText);
  const parentToolCallId = request.postProcessingFinal
    ? request.parentToolCallId
    : currentTextEditOrigin();
  const toolCallId = request.postProcessingFinal ? request.toolCallId : currentTextEditToolCallId();
  const deferred =
    !skipPostEdit &&
    !request.postProcessingFinal &&
    deferPostEdit(request.resource.source, (signal) =>
      finalizeTextResource({
        ...request,
        context: {
          ...request.context,
          signal:
            request.context.signal === undefined
              ? signal
              : AbortSignal.any([request.context.signal, signal]),
        },
        savedText,
        ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
        ...(toolCallId === undefined ? {} : { toolCallId }),
        postProcessingFinal: true,
      }),
    );
  const requestedAfter = createTextDocument(request.resource.source, savedText);
  const transaction: TextPostEditTransaction = {
    source: request.requestedSource,
    resourceSource: request.resource.source,
    resolvedBy: request.resolvedBy,
    cwd: request.context.cwd,
    before: request.before,
    requestedAfter,
    ...(request.context.signal !== undefined && { signal: request.context.signal }),
  };
  const postEditContributions: TextPostEditContribution[] = deferred
    ? [{ id: "post-edit-scope", data: { formatting: { status: "deferred" } } }]
    : [];

  for (const registration of skipPostEdit ||
  deferred ||
  overwritten ||
  removed ||
  request.context.signal?.aborted
    ? []
    : request.postEditHandlers) {
    if (request.context.signal?.aborted) break;
    try {
      const data = await registration.handler(transaction);

      if (data !== undefined) {
        postEditContributions.push({ id: registration.id, data });
      }
    } catch {
      // Post-edit integrations do not change a successful write into a failure.
    }
  }

  if (overwritten)
    postEditContributions.push({
      id: "post-edit-interruption",
      data: {
        diffStatuses: [
          {
            text: "Another process changed the file after this edit, so post-edit processing was skipped. Read the file before editing it again.",
            tone: "warning",
          },
        ],
      },
    });
  if (!skipPostEdit && !deferred && request.context.signal?.aborted)
    postEditContributions.push({
      id: "post-edit-interruption",
      data: {
        diffStatuses: [
          {
            text: "Post-edit processing was interrupted. Read the saved file before retrying.",
            tone: "warning",
          },
        ],
      },
    });
  const finalText =
    !skipPostEdit && !deferred && request.resource.read
      ? ((await readSavedText(request.resource, request.context)) ?? savedText)
      : savedText;

  const finalAfter = createTextDocument(request.resource.source, finalText);
  const completion: TextEditCompletion = {
    ...(toolCallId === undefined ? {} : { toolCallId }),
    ...(parentToolCallId === undefined ? {} : { parentToolCallId }),
    source: request.requestedSource,
    resourceSource: request.resource.source,
    resolvedBy: request.resolvedBy,
    cwd: request.context.cwd,
    existed: request.existed,
    before: request.before,
    ...(request.postProcessingFinal ? { beforePostProcessing: requestedAfter } : {}),
    after: finalAfter,
    intent: request.context.intent ?? "edit",
    postProcessing: deferred
      ? "deferred"
      : request.context.signal?.aborted || overwritten
        ? "interrupted"
        : request.postProcessingFinal
          ? "final"
          : "complete",
  };

  for (const listener of request.editCompletionListeners) {
    try {
      const feedback = await listener(completion);
      if (feedback !== undefined && feedback.feedback.trim().length > 0) {
        postEditContributions.push({
          id: "after-edit",
          data: {
            diffStatuses: [
              {
                text: feedback.feedback,
                origin: "after-edit",
                tone: feedback.tone === "info" ? "muted" : feedback.tone,
              },
            ],
          },
        });
      }
    } catch {
      // Completion observers cannot turn a successful write into a failure.
    }
  }

  return {
    source: request.requestedSource,
    resolvedBy: request.resolvedBy,
    existed: request.existed,
    before: request.before,
    after: finalAfter,
    postEditContributions,
  };
}
