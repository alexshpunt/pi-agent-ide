import { requiredValue } from "pi-agent-invariant";
import { Text } from "@earendil-works/pi-tui";
import { type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  createRangeTracker,
  isAgentContent,
  isResourceResolutionAttempt,
  ResourceError,
  resourceScheduler,
  resourceAccesses,
  type ResourceResolver,
  type ResourceResolverContext,
  type ResultRange,
} from "pi-agent-resource";
import {
  type PresentedTextRow,
  type TextDocument,
  type TextLine,
  type TextLinePresentation,
  type TextPresentationContext,
  isTextTargetResolutionAttempt,
  type TextTargetResolver,
  type TextTargetResolutionAttempt,
} from "pi-agent-text";
import { withBlockedToolResult } from "pi-agent-tool-call-interception";

import {
  isFragmentResolverRegistration,
  isReadFragmentResolution,
  isReadHandlerRegistration,
  isReadViewRegistration,
  isResourceResolverRegistration,
  isTextTargetResolverRegistration,
  type FragmentResolverRegistration,
  type ReadHandlerRegistration,
  type ReadPipelineContext,
  type ReadRequest,
  type ReadFailure,
  type ReadPipelineStage,
  type ReadResultDetails,
  type ReadResultRenderer,
  type ReadResourceGuardRegistration,
  type ReadStageOutcome,
  type ReadState,
  type ReadToolResult,
  type ReadCompletionListener,
  type ReadViewRegistration,
  type ResourceResolverRegistration,
  type TextTargetResolverRegistration,
} from "#src/api/tools/read.ts";
import { explainReadWindow, limitReadOutput } from "#src/core/tools/read/output-truncation.ts";
import { createReadResultRenderer, renderReadCall } from "#src/core/tools/read/read-renderer.ts";
import {
  createReadState,
  failureResult,
  projectReadState,
  resolveTextRange,
  withReadCancellation,
} from "#src/core/tools/read/read-result.ts";
import { TempResourceStore } from "pi-agent-resource";

import {
  type readToolParameters,
  describeReadParameters,
  type ReadParameterText,
  readRequestsOf,
} from "#src/api/read-parameters.ts";
import { readValue } from "#src/core/value/read-value.ts";
import { valueResult } from "#src/core/value/value-result.ts";
import { readRaw } from "#src/core/tools/read/raw-read.ts";
import { readOutputSchema, structuredRead } from "./read/structured-result.ts";
import { listReadResult } from "./read/list-result.ts";
import { notifyReadListeners, readCompletionEvents } from "./read/completion-events.ts";

const fallbackReadRenderer = createReadResultRenderer({ kind: "source" });

interface RegisteredResourceGuard {
  readonly pluginId: string;
  readonly registration: ReadResourceGuardRegistration;
}

interface RegisteredResolver {
  readonly example?: string;
  readonly recoverFailure?: ResourceResolverRegistration["recoverFailure"];
  readonly resolver: ResourceResolver;
  readonly matchesCall?: (source: string) => boolean;
  readonly renderCall?: NonNullable<ToolDefinition["renderCall"]>;
  readonly renderResult?: ReadResultRenderer;
  readonly preserveTruncatedOutput: boolean;
  readonly priority: number;
  readonly order: number;
}

interface RegisteredHandler {
  readonly pluginId: string;
  readonly registration: ReadHandlerRegistration;
}

interface RegisteredView {
  readonly pluginId: string;
  readonly registration: ReadViewRegistration;
  readonly order: number;
}

interface RegisteredFragment {
  readonly registration: FragmentResolverRegistration;
  readonly priority: number;
  readonly order: number;
}

interface ViewContribution {
  readonly presenterId: string;
  readonly document: TextDocument;
}

export interface ReadToolContributions {
  readonly resourceGuards?: readonly ReadResourceGuardRegistration[];
  readonly resolvers?: readonly ResourceResolverRegistration[];
  readonly targetResolvers?: readonly TextTargetResolverRegistration[];
  readonly handlers?: readonly ReadHandlerRegistration[];
  readonly views?: readonly ReadViewRegistration[];
  readonly fragments?: readonly FragmentResolverRegistration[];
  readonly readListeners?: readonly ReadCompletionListener[];
}

type ReadObserver = (result: ReadToolResult, cwd: string, nested: boolean) => Promise<void>;
export interface ReadTool {
  /** Shares the read runtime's temporary resource store with composed operations. */
  saveTemporary(text: string): Promise<string>;
  /** Sets the saver used before agent-facing text is truncated. */
  setOutputSaver(saver: (text: string) => Promise<string>): void;
  /** Observe only tool calls, never internal rereads. */
  setReadObserver(observer: ReadObserver): void;
  /** Runs after a script got the complete text of a source. */
  setTextObserver(observer: TextObserver): void;
  readonly tool: ToolDefinition<typeof readToolParameters, ReadResultDetails>;
  execute(
    request: ReadPipelineContext["request"],
    context: ResourceResolverContext,
    audience?: "agent" | "script",
  ): Promise<ReadToolResult>;
  executeWith(
    resolver: ResourceResolver,
    request: ReadRequest,
    context: ResourceResolverContext,
    audience?: "agent" | "script",
  ): Promise<ReadToolResult>;
  registerContributions(pluginId: string, contributions: ReadToolContributions): void;
  dispose(): Promise<void>;
}

/** `stored` is the text as the file has it, with its line endings. */
type TextObserver = (source: string, stored: string, cwd: string) => Promise<void>;

const DESCRIPTION =
  'Global function read(source): returns the whole value of a file, a folder, a web page or another address, also over SSH: text as a string, a folder as an array of names, an image for image(), any other file as a Uint8Array. read(source, { filter, map }) goes through the lines of a large file and returns an array. Example: await read("big.log", { filter: line => line.includes("ERROR"), map: (line, index) => `${index + 1}: ${line}` }).';

/** Creates a read pipeline whose prompt contributions reflect the currently installed plugins. */
export function createReadTool(
  pluginPromptGuidelines?: () => readonly string[],
  presentation:
    | "full"
    | "compact"
    | "disabled"
    | (() => "full" | "compact" | "disabled") = "compact",
  parameterDescriptions?: () => ReadParameterText,
  /** Whether another tool, such as a Codemode script, issued this tool call. */
  isNestedCall?: (toolCallId: string) => boolean,
): ReadTool {
  const temporaryResources = new TempResourceStore();
  let outputSaver: ((text: string) => Promise<string>) | undefined;
  let readObserver: ReadObserver | undefined;
  let textObserver: TextObserver | undefined;
  const readListeners: ReadCompletionListener[] = [];
  const resolvers: RegisteredResolver[] = [
    {
      resolver: temporaryResources.resolver,
      preserveTruncatedOutput: false,
      priority: Number.MIN_SAFE_INTEGER,
      order: 0,
    },
  ];
  const resourceGuards: RegisteredResourceGuard[] = [];
  const handlers: RegisteredHandler[] = [];
  const views: RegisteredView[] = [];
  const fragments: RegisteredFragment[] = [];
  const targetResolvers: {
    readonly resolver: TextTargetResolver;
    readonly priority: number;
    readonly order: number;
  }[] = [];
  const toolId = "read";

  return {
    saveTemporary: (text) => temporaryResources.save(text),
    setOutputSaver(saver) {
      outputSaver = saver;
    },
    setReadObserver(observer) {
      readObserver = observer;
    },
    setTextObserver(observer) {
      textObserver = observer;
    },
    tool: {
      name: toolId,
      exposure: "direct",
      namespace: { name: "ide_read", description: "Read resources and compare sources." },
      // Resource plugins can run processes and change live session state.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      label: toolId,

      promptSnippet: "Read supported sources as text or bytes, with optional views",
      get description() {
        const examples = resolvers.flatMap(({ example }) => example ?? []);
        const [scheme] = examples[0]?.match(/^[^:]+:/u) ?? [];
        const addresses =
          scheme === undefined
            ? ""
            : ` Texts of services have addresses: ${examples.join(", ")}. read("${scheme}") shows all their forms.`;
        return `${DESCRIPTION}${addresses}`;
      },
      get promptGuidelines(): string[] {
        return [...(pluginPromptGuidelines?.() ?? [])];
      },
      get parameters() {
        return describeReadParameters(parameterDescriptions?.() ?? {});
      },
      outputSchema: readOutputSchema,
      renderCall(arguments_, theme, context) {
        const source = typeof arguments_.path === "string" ? arguments_.path : undefined;
        const renderer =
          source === undefined
            ? undefined
            : resolvers.find(({ matchesCall }) => matchesCall?.(source) === true)?.renderCall;
        const mode = context.expanded
          ? "full"
          : typeof presentation === "function"
            ? presentation()
            : presentation;
        if (mode === "disabled") return new Text(theme.fg("toolTitle", "read"), 0, 0);
        return (renderer ?? renderReadCall)(arguments_, theme, {
          ...context,
          expanded: mode === "full",
        });
      },
      renderResult(result, options, theme, context) {
        const resolvedBy = result.details.resolvedBy;
        const renderer =
          resolvedBy === undefined
            ? undefined
            : resolvers.find(({ resolver }) => resolver.id === resolvedBy)?.renderResult;
        const mode = options.expanded
          ? "full"
          : typeof presentation === "function"
            ? presentation()
            : presentation;
        if (mode === "disabled" && !context.isError && !options.isPartial)
          return new Text(theme.fg("success", "✓ read"), 0, 0);
        return (renderer ?? fallbackReadRenderer)(
          result,
          { ...options, expanded: mode === "full" },
          theme,
          context,
        );
      },
      async execute(toolCallId, parameters, signal, _onUpdate, context) {
        const resolverContext: ResourceResolverContext = {
          cwd: context.cwd,
          ...(signal !== undefined && { signal }),
        };
        // A Read that another tool issued, such as a Codemode script, gets complete data.
        const nested = isNestedCall?.(toolCallId) === true;
        const readOne = async (request: ReadRequest): Promise<ReadToolResult> => {
          try {
            const result = await executeRead(
              request,
              resolverContext,
              resolvers,
              handlers,
              views,
              temporaryResources,
              fragments,
              targetResolvers,
              resourceGuards,
              "agent",
              outputSaver,
              nested ? "none" : "model",
            );
            const checked = withReadCancellation(result, request.path, signal);
            const structured = structuredRead(checked, { complete: nested });
            if (!structured.isError) {
              await readObserver?.(checked, context.cwd, nested);
              if (readListeners.length > 0)
                await notifyReadListeners(
                  [...readListeners],
                  readCompletionEvents(checked, { toolCallId, cwd: context.cwd, nested, request }),
                );
            }
            return withoutScriptData(structured);
          } catch (error) {
            if (signal?.aborted) throw error;
            return structuredRead(
              failureResult({
                code: "READ_FAILED",
                source: request.path,
                message: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        };
        if (parameters.value !== undefined && typeof parameters.path === "string") {
          const request = { path: parameters.path, value: parameters.value };
          const answer = await readValue(
            request,
            { ...resolverContext, audience: "script" },
            resolvers
              .toSorted((left, right) => left.priority - right.priority || left.order - right.order)
              .map(({ resolver }) => resolver),
            resourceGuards.map(({ registration }) => registration),
          );
          if (answer.source !== undefined && answer.stored !== undefined)
            await textObserver?.(answer.source, answer.stored, context.cwd);
          const result = valueResult(answer);
          if (readListeners.length > 0)
            await notifyReadListeners(
              [...readListeners],
              readCompletionEvents(result, { toolCallId, cwd: context.cwd, nested, request }),
            );
          return result;
        }
        const requests = readRequestsOf(parameters);
        if (!Array.isArray(parameters.path)) return readOne(requests[0] ?? {});
        return listReadResult(
          requests.map((request) => request.path ?? ""),
          await Promise.all(requests.map(readOne)),
        );
      },
    },
    async execute(request, context, audience = "agent"): Promise<ReadToolResult> {
      const result = await executeRead(
        request,
        context,
        resolvers,
        handlers,
        views,
        temporaryResources,
        fragments,
        targetResolvers,
        resourceGuards,
        audience,
        outputSaver,
      );
      return withReadCancellation(result, request.path, context.signal);
    },
    async executeWith(resolver, request, context, audience = "agent") {
      const result = await executeRead(
        request,
        context,
        [{ resolver, preserveTruncatedOutput: false, priority: 0, order: 0 }],
        handlers,
        views,
        temporaryResources,
        fragments,
        targetResolvers,
        resourceGuards,
        audience,
        outputSaver,
      );
      return withReadCancellation(result, request.path, context.signal);
    },
    registerContributions(pluginId, contributions): void {
      const incomingResourceGuards = [...(contributions.resourceGuards ?? [])];
      const incomingResolvers = [...(contributions.resolvers ?? [])];
      const incomingTargetResolvers = [...(contributions.targetResolvers ?? [])];
      const incomingHandlers = [...(contributions.handlers ?? [])];
      const incomingViews = [...(contributions.views ?? [])];
      const incomingFragments = [...(contributions.fragments ?? [])];
      const incomingReadListeners = [...(contributions.readListeners ?? [])];
      if (incomingReadListeners.some((listener) => typeof listener !== "function"))
        throw new TypeError(`Plugin ${pluginId} provided an invalid Read completion listener`);
      const guardIds = new Set(resourceGuards.map(({ registration }) => registration.id));
      for (const registration of incomingResourceGuards) {
        if (registration.id.trim().length === 0 || typeof registration.guard !== "function")
          throw new TypeError(`Plugin ${pluginId} provided an invalid Resource guard`);
        if (guardIds.has(registration.id))
          throw new Error(`Resource guard ${registration.id} is already registered`);
        guardIds.add(registration.id);
      }
      validateContributions(pluginId, incomingResolvers, incomingHandlers, resolvers, handlers);
      validateFragmentRegistrations(pluginId, incomingFragments, fragments);
      const targetResolverIds = new Set(targetResolvers.map(({ resolver }) => resolver.id));
      for (const registration of incomingTargetResolvers) {
        if (!isTextTargetResolverRegistration(registration)) {
          throw new TypeError(`Plugin ${pluginId} provided an invalid text target resolver`);
        }
        if (targetResolverIds.has(registration.resolver.id)) {
          throw new Error(`Text target resolver ${registration.resolver.id} is already registered`);
        }
        targetResolverIds.add(registration.resolver.id);
      }
      const viewNames = new Set(views.map(({ registration }) => registration.view));
      const presenterIds = new Set(
        views.map(({ registration }) => `${registration.view}/${registration.presenter.id}`),
      );

      for (const registration of incomingViews) {
        if (!isReadViewRegistration(registration)) {
          throw new TypeError(`Plugin ${pluginId} provided an invalid view registration`);
        }

        const key = `${registration.view}/${registration.presenter.id}`;

        if (presenterIds.has(key)) {
          throw new Error(
            `View ${registration.view} already has a presenter ${registration.presenter.id}`,
          );
        }

        viewNames.add(registration.view);
        presenterIds.add(key);
      }

      for (const registration of incomingResourceGuards)
        resourceGuards.push({ pluginId, registration });
      readListeners.push(...incomingReadListeners);

      for (const registration of incomingResolvers) {
        resolvers.push({
          ...(registration.example !== undefined && { example: registration.example }),
          resolver: registration.resolver,
          ...(registration.matchesCall !== undefined && {
            matchesCall: registration.matchesCall,
            renderCall: registration.renderCall,
          }),
          ...(registration.renderResult !== undefined && {
            renderResult: registration.renderResult,
          }),
          priority: registration.priority ?? 0,
          preserveTruncatedOutput: registration.preserveTruncatedOutput ?? false,
          ...(registration.recoverFailure === undefined
            ? {}
            : { recoverFailure: registration.recoverFailure }),
          order: resolvers.length,
        });
      }

      for (const registration of incomingTargetResolvers) {
        targetResolvers.push({
          resolver: registration.resolver,
          priority: registration.priority ?? 0,
          order: targetResolvers.length,
        });
      }

      for (const registration of incomingHandlers) {
        handlers.push({ pluginId, registration });
      }

      for (const registration of incomingViews) {
        views.push({ pluginId, registration, order: views.length });
      }

      for (const registration of incomingFragments) {
        fragments.push({
          registration,
          priority: registration.priority ?? 0,
          order: fragments.length,
        });
      }
    },
    dispose(): Promise<void> {
      return temporaryResources.dispose();
    },
  };
}

async function executeRead(
  request: ReadPipelineContext["request"],
  resolverContext: ResourceResolverContext,
  resolvers: readonly RegisteredResolver[],
  handlers: readonly RegisteredHandler[],
  views: readonly RegisteredView[],
  temporaryResources: TempResourceStore,
  fragmentResolvers: readonly RegisteredFragment[],
  targetResolvers: readonly {
    readonly resolver: TextTargetResolver;
    readonly priority: number;
    readonly order: number;
  }[],
  resourceGuards: readonly RegisteredResourceGuard[],
  audience: "agent" | "script" = "agent",
  outputSaver?: (text: string) => Promise<string>,
  outputLimit: "model" | "none" = "model",
): Promise<ReadToolResult> {
  if (request.path?.startsWith("raw:"))
    return readRaw(
      request,
      resolverContext,
      audience,
      resourceGuards,
      [...resolvers]
        .sort((left, right) => left.priority - right.priority || left.order - right.order)
        .map(({ resolver }) => resolver),
      outputLimit,
    );
  resolverContext = { ...resolverContext, audience };
  const limitOutput = readOutputLimiter(audience, outputLimit, outputSaver);
  const resolverSnapshot = [...resolvers].sort(
    (left, right) => left.priority - right.priority || left.order - right.order,
  );
  const handlerSnapshot = [...handlers];
  const viewSnapshot = [...views].sort(
    (left, right) =>
      (left.registration.priority ?? 0) - (right.registration.priority ?? 0) ||
      left.order - right.order,
  );
  const fragmentSnapshot = [...fragmentResolvers].sort(
    (left, right) => left.priority - right.priority || left.order - right.order,
  );
  const targetSnapshot = [...targetResolvers].sort(
    (left, right) => left.priority - right.priority || left.order - right.order,
  );
  const rawRequestedViews = request.views ?? [];
  const requestedViews = new Set(rawRequestedViews.map(viewName));
  const knownViews = new Set([...viewSnapshot.map(({ registration }) => registration.view)]);
  const explicitViews = [...new Set(request.views ?? [])];
  const nativeViews = new Set(
    viewSnapshot
      .filter(({ registration }) => registration.contentKind === "any")
      .map(({ registration }) => registration.view),
  );
  const viewWarnings: ReadViewWarnings = {
    ignored: explicitViews.filter((view) => !knownViews.has(viewName(view))),
    textOnly: explicitViews.filter(
      (view) => knownViews.has(viewName(view)) && !nativeViews.has(viewName(view)),
    ),
  };
  if (request.path !== undefined && targetSnapshot.length > 0) {
    const targeted = await resolveTextTargets(
      request,
      resolverContext,
      targetSnapshot,
      resolverSnapshot,
      handlerSnapshot,
      viewSnapshot,
      requestedViews,
      viewWarnings,
      audience,
      resourceGuards,
      outputSaver,
      outputLimit,
    );
    if (targeted !== undefined) return targeted;
  }
  let pipeline: ReadPipelineContext = {
    inputScope: "source",
    request: { ...request },
    resolverContext,
    audience,
    outputLimit,
  };

  if (!pipeline.request.path?.startsWith("temp:")) {
    const preRead = await runPreReadHandlers(pipeline, handlerSnapshot);

    if (preRead.kind === "return") {
      const limitResourceOutput = readOutputLimiter(audience, outputLimit, (text) =>
        temporaryResources.saveFile(text),
      );
      return withViewWarnings(
        await limitResourceOutput(preRead.result, pipeline.request, undefined, {
          savedByteContinuation: true,
        }),
        viewWarnings,
      );
    }

    pipeline = preRead.context;
  }

  const source = pipeline.request.path;

  if (source === undefined || source.length === 0) {
    return failureResult({ code: "INVALID_REQUEST", message: "No source was provided" });
  }

  let resolved = await resolveSource(
    pipeline,
    resolverSnapshot,
    resourceGuards,
    request.path ?? source,
  );
  let anchoredFragment: string | undefined;

  // Resource-first rule: when reading the whole source fails, split off an anchor fragment
  // and try the bare source. If the bare source fails too, keep the original error: a
  // resolver that claimed the full source owns its own read errors, and replacing its
  // message with the bare-source error would be misleading.
  if (
    resolved.kind === "return" &&
    resolved.result.isError === true &&
    isRetryableFailure(resolved.result) &&
    !source.startsWith("temp:")
  ) {
    const split = splitAnchoredSource(source);

    if (split !== undefined) {
      const wholeSource = { result: resolved, pipeline };
      const barePipeline: ReadPipelineContext = {
        ...pipeline,
        inputScope: "selection",
        request: { ...pipeline.request, path: split.source },
      };
      const retried = await resolveSource(
        barePipeline,
        resolverSnapshot,
        resourceGuards,
        request.path ?? source,
      );

      if (retried.kind === "continue") {
        resolved = retried;
        pipeline = barePipeline;
        anchoredFragment = split.fragment;
      } else {
        resolved = wholeSource.result;
      }
    }
  }
  if (resolved.kind === "return") {
    return limitOutput(resolved.result, pipeline.request);
  }

  pipeline = resolved.context;

  let origin: number | undefined;

  if (anchoredFragment !== undefined) {
    const outcome = await resolveAnchoredOrigin(pipeline, fragmentSnapshot, anchoredFragment);

    if (typeof outcome !== "number") {
      return outcome;
    }

    origin = outcome;
  }

  if (pipeline.state?.textMode === "final") {
    return withViewWarnings(
      await limitOutput(
        projectReadState(pipeline.state, pipeline.request, { originLine: origin, audience }),
        pipeline.request,
        undefined,
        { originLine: origin },
      ),
      viewWarnings,
    );
  }

  const processed = await runReadHandlers(pipeline, handlerSnapshot);

  if (processed.kind === "return") {
    return withViewWarnings(
      await limitOutput(processed.result, pipeline.request, undefined, { originLine: origin }),
      viewWarnings,
    );
  }

  pipeline = processed.context;
  pipeline = await runTextPresenters(pipeline, viewSnapshot, requestedViews, origin);
  const projected = projectReadState(requiredValue(pipeline.state), pipeline.request, {
    audience,
    originLine: origin,
  });
  pipeline = { ...pipeline, result: projected };
  const postRead = await runPostReadHandlers(pipeline, handlerSnapshot);
  const result =
    postRead.kind === "return" ? postRead.result : requiredValue(postRead.context.result);
  const saveFullOutput =
    pipeline.request.limit === undefined && pipeline.state?.preserveTruncatedOutput === true
      ? (text: string): Promise<string> => temporaryResources.save(text)
      : undefined;
  return withViewWarnings(
    await limitOutput(result, pipeline.request, saveFullOutput, { originLine: origin }),
    viewWarnings,
  );
}

/**
 * Failures that allow the anchored-source retry. READ_FAILED is included because
 * filesystem-style resolvers read lazily inside resolution, so a missing
 * `<path>#<anchor>` file surfaces as READ_FAILED.
 */
const RETRYABLE_FAILURE_CODES: ReadonlySet<ReadFailure["code"]> = new Set([
  "INVALID_RESOLVER_RESULT",
  "NO_RESOLVER",
  "READ_FAILED",
  "RESOLVE_FAILED",
]);

/** True when reading the whole source failed for a reason an anchor split might fix. */
function isRetryableFailure(result: ReadToolResult): boolean {
  const failure = result.details.failure;
  // A declared provider failure belongs to the complete source, not a text anchor.
  return (
    failure !== undefined &&
    !(failure.cause instanceof ResourceError) &&
    RETRYABLE_FAILURE_CODES.has(failure.code)
  );
}

async function resolveTextTargets(
  request: ReadPipelineContext["request"],
  resolverContext: ResourceResolverContext,
  targetResolvers: readonly {
    readonly resolver: TextTargetResolver;
    readonly priority: number;
    readonly order: number;
  }[],
  resolvers: readonly RegisteredResolver[],
  handlers: readonly RegisteredHandler[],
  views: readonly RegisteredView[],
  requestedViews: ReadonlySet<string>,
  viewWarnings: ReadViewWarnings,
  audience: "agent" | "script",
  resourceGuards: readonly RegisteredResourceGuard[],
  outputSaver?: (text: string) => Promise<string>,
  outputLimit: "model" | "none" = "model",
): Promise<ReadToolResult | undefined> {
  const limitOutput = readOutputLimiter(audience, outputLimit, outputSaver);
  for (const { resolver } of targetResolvers) {
    let rawAttempt: unknown;
    try {
      rawAttempt = await resolver.tryResolve(request.path ?? "", resolverContext);
    } catch (error) {
      return failureResult({
        code: "RESOLVE_FAILED",
        source: request.path,
        message: appendErrorMessage(`Text target resolver ${resolver.id} failed`, error),
        cause: error,
      });
    }
    if (!isTextTargetResolutionAttempt(rawAttempt)) {
      return failureResult({
        code: "INVALID_RESOLVER_RESULT",
        source: request.path,
        message: `Text target resolver ${resolver.id} returned an invalid result`,
        cause: rawAttempt,
      });
    }
    const attempt: TextTargetResolutionAttempt = rawAttempt;
    if (attempt.kind === "not-handled") continue;
    if (attempt.kind === "rejected")
      return failureResult({
        code: "RESOLVE_FAILED",
        source: request.path,
        message: attempt.rejection.reason,
      });
    if (attempt.kind === "failed")
      return failureResult({
        code: "RESOLVE_FAILED",
        source: request.path,
        message: attempt.error instanceof Error ? attempt.error.message : String(attempt.error),
      });
    if (attempt.targets.length === 0)
      return failureResult({
        code: "RESOLVE_FAILED",
        source: request.path,
        message: "Text target resolver returned no targets",
      });
    const chunks: string[] = [];
    const resources: ReadToolResult[] = [];
    let firstDetails: ReadResultDetails | undefined;
    const pending = attempt.targets.flatMap((target) => {
      const ranges = target.ranges ?? [
        { start: { lineNumber: 1, column: 0 }, end: { lineNumber: 1, column: 1 } },
      ];
      return ranges.map(async (resolvedRange): Promise<ReadToolResult> => {
        const sourceTarget = request.path?.startsWith("RESULT#") ? request.path : undefined;
        let rangePipeline: ReadPipelineContext = {
          inputScope: "selection",
          sourceTarget,
          request: {
            ...request,
            path: target.source,
            limit: request.limit ?? selectionLimit(resolvedRange, sourceTarget),
          },
          resolverContext,
          audience,
          outputLimit,
        };
        if (!target.source.startsWith("temp:")) {
          const preRead = await runPreReadHandlers(rangePipeline, handlers);
          if (preRead.kind === "return") {
            if (preRead.result.isError === true)
              return withViewWarnings(preRead.result, viewWarnings);
            return preRead.result;
          }
          rangePipeline = preRead.context;
        }
        const resolved = await resolveSource(
          rangePipeline,
          resolvers,
          resourceGuards,
          request.path ?? target.source,
        );
        if (resolved.kind === "return") {
          return withViewWarnings(resolved.result, viewWarnings);
        }
        // The range was selected in `expectedContent`. Another session may have written the
        // source since, so the range moves onto the text this Read acquired, or fails.
        const acquired = acquiredText(resolved.context);
        const expected = target.expectedContent;
        const tracker =
          expected === undefined || acquired === undefined
            ? undefined
            : createRangeTracker(expected, acquired);
        const range = tracker === undefined ? resolvedRange : tracker.move(resolvedRange);
        if (range === undefined)
          return withViewWarnings(
            failureResult({
              code: "RESOLVE_FAILED",
              source: target.source,
              message: `${target.source} changed after the selection was resolved: ${requiredValue(tracker).describe(resolvedRange)}. Repeat the call that returned the reference for current references.`,
            }),
            viewWarnings,
          );
        const processed = await runReadHandlers(
          {
            ...resolved.context,
            request: {
              ...resolved.context.request,
              limit: request.limit ?? selectionLimit(range, sourceTarget),
            },
          },
          handlers,
        );
        if (processed.kind === "return") {
          if (processed.result.isError === true)
            return withViewWarnings(processed.result, viewWarnings);
          return processed.result;
        }
        const presented = await runTextPresenters(processed.context, views, requestedViews);
        const projected = projectReadState(requiredValue(presented.state), presented.request, {
          audience,
          originLine: range.start.lineNumber,
        });
        const postRead = await runPostReadHandlers({ ...presented, result: projected }, handlers);
        if (projected.isError === true) return withViewWarnings(projected, viewWarnings);
        const result =
          postRead.kind === "return" ? postRead.result : requiredValue(postRead.context.result);
        if (result.isError === true) return withViewWarnings(result, viewWarnings);
        return audience === "script"
          ? result
          : explainReadWindow(
              result,
              { ...presented.request, limit: request.limit },
              {
                originLine: range.start.lineNumber,
              },
            );
      });
    });
    const completed = await Promise.allSettled(pending);
    for (const outcome of completed) {
      if (outcome.status === "rejected") throw outcome.reason;
      const result = outcome.value;
      if (result.isError === true) return withViewWarnings(result, viewWarnings);
      for (const block of result.content) {
        if (block.type === "text") chunks.push(block.text);
      }
      resources.push(result);
      firstDetails ??= result.details;
    }
    const aggregate = {
      script:
        resources.length === 1 && resources[0]?.script !== undefined
          ? resources[0].script
          : {
              kind: "resources" as const,
              source: request.path,
              resources: resources.map((result) => requiredValue(result.script)),
            },
      content: [{ type: "text", text: chunks.join("\n") }],
      details:
        audience === "script"
          ? { source: request.path, resources }
          : (firstDetails ?? { source: request.path }),
    } satisfies ReadToolResult;
    return withViewWarnings(
      await limitOutput(aggregate, { path: request.path, views: request.views }),
      viewWarnings,
    );
  }
  return undefined;
}

/**
 * Script data stays whole. A Read that another tool issued keeps its window notices but not the
 * model's output budget, because its text reaches that tool rather than the model.
 */
function readOutputLimiter(
  audience: "agent" | "script",
  outputLimit: "model" | "none",
  outputSaver: ((text: string) => Promise<string>) | undefined,
): typeof limitReadOutput {
  if (audience === "script") return async (result) => result;
  if (outputLimit === "none")
    return async (result, request, _fallback, options) =>
      explainReadWindow(result, request, options);
  return (result, request, fallback, options) =>
    limitReadOutput(result, request, outputSaver ?? fallback, options);
}

/**
 * Pi keeps a returned result for the rest of the session, including fields it does not use. The
 * script data has served as structured content by now, and its lines are cut from the whole
 * source text, which they would keep in memory.
 */
function withoutScriptData(result: ReadToolResult): ReadToolResult {
  const { script: _script, ...rest } = result;
  return rest;
}

const ANCHOR_SEPARATOR = "#";

/** Splits `path#fragment`; returns undefined when there is nothing to anchor. */
function splitAnchoredSource(
  source: string,
): { readonly source: string; readonly fragment: string } | undefined {
  const index = source.indexOf(ANCHOR_SEPARATOR);

  if (index <= 0 || index === source.length - 1) {
    return undefined;
  }

  return {
    source: source.slice(0, index),
    fragment: source.slice(index + ANCHOR_SEPARATOR.length),
  };
}

type AnchoredOriginOutcome = number | ReadToolResult;

async function resolveAnchoredOrigin(
  pipeline: ReadPipelineContext,
  fragments: readonly RegisteredFragment[],
  fragment: string,
): Promise<AnchoredOriginOutcome> {
  const state = requiredValue(pipeline.state);

  if (state.contentKind !== "text") {
    return failureResult({
      code: "UNSUPPORTED_RANGE",
      source: state.source,
      resolverId: state.resolvedBy,
      message: "Anchored reads require textual content. Read this source without an anchor.",
    });
  }

  if (fragments.length === 0) {
    return failureResult({
      code: "NO_FRAGMENT_RESOLVER",
      source: state.source,
      message: `No fragment resolver is registered for anchor "${fragment}"`,
    });
  }

  for (const { registration } of fragments) {
    let outcome: unknown;

    try {
      outcome = await registration.resolve({
        source: state.source,
        fragment,
        text: state.text,
        cwd: pipeline.resolverContext.cwd,
        ...(pipeline.resolverContext.signal !== undefined && {
          signal: pipeline.resolverContext.signal,
        }),
      });
    } catch (error) {
      return failureResult({
        code: "FRAGMENT_FAILED",
        source: state.source,
        resolverId: registration.id,
        message: appendErrorMessage(`Fragment resolver ${registration.id} failed`, error),
        cause: error,
      });
    }

    if (!isReadFragmentResolution(outcome)) {
      return failureResult({
        code: "INVALID_RESOLVER_RESULT",
        source: state.source,
        resolverId: registration.id,
        message: `Fragment resolver ${registration.id} returned an invalid result`,
        cause: outcome,
      });
    }

    if (outcome.kind === "not-handled") {
      continue;
    }

    if (outcome.kind === "failed") {
      return failureResult({
        code: "FRAGMENT_FAILED",
        source: state.source,
        resolverId: registration.id,
        message: outcome.message,
        ...(outcome.retryPath !== undefined && {
          retry: { path: outcome.retryPath, views: ["anchors"] },
        }),
      });
    }

    if (
      !Number.isInteger(outcome.originLine) ||
      outcome.originLine < 1 ||
      outcome.originLine > state.text.lines.length
    ) {
      return failureResult({
        code: "INVALID_RESOLVER_RESULT",
        source: state.source,
        resolverId: registration.id,
        message: "The fragment resolved outside the source.",
        retry: { path: state.source },
      });
    }

    return outcome.originLine;
  }

  return failureResult({
    code: "NO_FRAGMENT_RESOLVER",
    source: state.source,
    message: `No fragment resolver handled anchor "${fragment}"`,
  });
}

/** Lines a selected range covers; a `RESULT#` range ending inside a line includes that line. */
function selectionLimit(range: ResultRange, sourceTarget: string | undefined): number {
  return Math.max(
    1,
    range.end.lineNumber -
      range.start.lineNumber +
      (sourceTarget !== undefined && range.end.column > 0 ? 1 : 0),
  );
}

/** The source text a Read acquired, as its resolver returned it; undefined for other content. */
function acquiredText(context: ReadPipelineContext): string | undefined {
  if (context.sourceText !== undefined) return context.sourceText;
  return context.state?.contentKind === "text" ? context.state.text.content : undefined;
}

async function resolveSource(
  initialContext: ReadPipelineContext,
  resolvers: readonly RegisteredResolver[],
  resourceGuards: readonly RegisteredResourceGuard[],
  requestedSource: string,
): Promise<ReadStageOutcome> {
  const source = requiredValue(initialContext.request.path);
  const resolverContext = initialContext.resolverContext;

  for (const registeredResolver of resolvers) {
    const { resolver } = registeredResolver;
    const recoveredFailure = async (failure: ReadFailure): Promise<ReadToolResult> => {
      try {
        const candidates = await registeredResolver.recoverFailure?.(failure, resolverContext);
        return failureResult({ ...failure, ...(candidates?.length ? { candidates } : {}) });
      } catch {
        // A failed hint search must never replace the original read error.
        return failureResult(failure);
      }
    };
    let attempt: unknown;

    try {
      attempt = await resolver.tryResolve(source, resolverContext);
    } catch (error) {
      return {
        kind: "return",
        result: await recoveredFailure({
          code: "RESOLVE_FAILED",
          source,
          resolverId: resolver.id,
          message: appendErrorMessage(`Resolver ${resolver.id} failed`, error),
          cause: error,
        }),
      };
    }

    if (!isResourceResolutionAttempt(attempt)) {
      return {
        kind: "return",
        result: failureResult({
          code: "INVALID_RESOLVER_RESULT",
          source,
          resolverId: resolver.id,
          message: `Resolver ${resolver.id} returned an invalid result`,
          cause: attempt,
        }),
      };
    }

    if (attempt.kind === "not-handled") {
      continue;
    }

    if (attempt.kind === "failed") {
      return {
        kind: "return",
        result: await recoveredFailure({
          code: "RESOLVE_FAILED",
          source,
          resolverId: resolver.id,
          message: appendErrorMessage(`Resolver ${resolver.id} failed`, attempt.error),
          cause: attempt.error,
        }),
      };
    }

    const resource = attempt.resource;

    if (resource.read === undefined) {
      return {
        kind: "return",
        result: failureResult({
          code: "UNSUPPORTED_CAPABILITY",
          source: resource.source,
          resolverId: resolver.id,
          message: `Resource ${resource.source} does not support reading`,
        }),
      };
    }

    for (const { registration } of resourceGuards) {
      try {
        const outcome = await registration.guard({
          requestedSource,
          resourceSource: resource.source,
          resolvedBy: resolver.id,
          cwd: resolverContext.cwd,
          request: initialContext.request,
          audience: initialContext.audience ?? "agent",
          ...(resolverContext.signal !== undefined && { signal: resolverContext.signal }),
        });
        if (outcome.kind === "rejected")
          return {
            kind: "return",
            result: withBlockedToolResult(
              failureResult({
                code: "READ_FAILED",
                source: resource.source,
                resolverId: resolver.id,
                message: `Read blocked by hook ${registration.id}: ${outcome.reason}`,
              }),
              outcome.reason,
            ),
          };
      } catch (error) {
        return {
          kind: "return",
          result: withBlockedToolResult(
            failureResult({
              code: "READ_FAILED",
              source: resource.source,
              resolverId: resolver.id,
              message: appendErrorMessage(
                `Read blocked because hook ${registration.id} failed`,
                error,
              ),
              cause: error,
            }),
            `Hook ${registration.id} failed`,
          ),
        };
      }
    }

    let content: unknown;

    try {
      content = await resourceScheduler.run(
        resourceAccesses(resource.source, resolverContext.cwd, "read"),
        () =>
          requiredValue(resource.read)({
            ...(resolverContext.signal !== undefined && { signal: resolverContext.signal }),
          }),
        resolverContext.signal,
      );
    } catch (error) {
      return {
        kind: "return",
        result: await recoveredFailure({
          code: "READ_FAILED",
          source: resource.source,
          resolverId: resolver.id,
          message: appendErrorMessage(`Unable to read ${resource.source}`, error),
          cause: error,
        }),
      };
    }

    if (!isAgentContent(content)) {
      return {
        kind: "return",
        result: failureResult({
          code: "INVALID_RESOURCE_CONTENT",
          source: resource.source,
          resolverId: resolver.id,
          message: `Resource ${resource.source} returned invalid content`,
          cause: content,
        }),
      };
    }

    let sourceText: string | undefined;
    if (resource.sourceBytes !== undefined) {
      try {
        sourceText = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(
          resource.sourceBytes,
        );
      } catch {
        /* Non-text source bytes never grant text-edit authority. */
      }
    }
    return {
      kind: "continue",
      context: {
        ...initialContext,
        ...(sourceText === undefined ? {} : { sourceText }),
        state: createReadState(content, resource.source, resolver.id, {
          preserveTruncatedOutput: registeredResolver.preserveTruncatedOutput,
          textMode: resolver.id === "temp" ? "final" : "normal",
          ...(resource.entries === undefined ? {} : { entries: resource.entries }),
        }),
      },
    };
  }

  const reason = `No resolver handled ${source}`;
  return {
    kind: "return",
    result: withBlockedToolResult(
      failureResult({
        code: "NO_RESOLVER",
        source,
        message: reason,
      }),
      reason,
    ),
  };
}

async function runPreReadHandlers(
  initialContext: ReadPipelineContext,
  handlers: readonly RegisteredHandler[],
): Promise<ReadStageOutcome> {
  let context = initialContext;

  for (const registered of handlers) {
    if (registered.registration.stage !== "pre-read") {
      continue;
    }

    const outcome = await invokeHandler(
      registered.registration.handler,
      context,
      registered.pluginId,
      "pre-read",
    );

    if (outcome.kind === "return") {
      return outcome;
    }

    context = outcome.context;
  }

  return { kind: "continue", context };
}

async function runReadHandlers(
  initialContext: ReadPipelineContext,
  handlers: readonly RegisteredHandler[],
): Promise<ReadStageOutcome> {
  const initialState = initialContext.state;
  const matchingHandlers =
    initialState === undefined
      ? []
      : handlers.filter(
          (registered) =>
            registered.registration.stage === "read" &&
            matchesReadState(registered.registration, initialState),
        );
  let context = initialContext;

  for (const registered of matchingHandlers) {
    const registration = registered.registration;

    if (registration.stage !== "read") {
      continue;
    }

    const outcome = await invokeHandler(registration.handler, context, registered.pluginId, "read");

    if (outcome.kind === "return") {
      return outcome;
    }

    context = outcome.context;
  }

  return { kind: "continue", context };
}

async function runTextPresenters(
  context: ReadPipelineContext,
  views: readonly RegisteredView[],
  requestedViews: ReadonlySet<string>,
  originLine?: number,
): Promise<ReadPipelineContext> {
  const state = context.state;

  if (state?.contentKind !== "text" || requestedViews.size === 0) {
    return context;
  }

  const document = state.text;
  const requestedRegistrations = views.filter(({ registration }) =>
    requestedViews.has(registration.view),
  );
  const includedViews = new Set(
    requestedRegistrations.flatMap(({ registration }) => registration.includes ?? []),
  );
  const activeViews = requestedRegistrations.filter(
    ({ registration }) => !includedViews.has(registration.view),
  );
  // A read of a few lines of a large file presents only those lines, unless a view shows more.
  const ranged =
    (context.request.offset !== undefined || context.request.limit !== undefined) &&
    !activeViews.some(({ registration }) => registration.showsLinesOutsideRange === true);
  const range = ranged
    ? resolveTextRange(context.request, document.lines.length, originLine)
    : undefined;
  const presentationContext: TextPresentationContext = {
    purpose: "read",
    ...(context.sourceText === undefined ? {} : { sourceText: context.sourceText }),
    audience: context.resolverContext.audience,
    requestedViews: context.request.views,
    source: state.source,
    cwd: context.resolverContext.cwd,
    resolvedBy: state.resolvedBy,
    ...(range !== undefined && {
      lineNumbers: new Set(
        document.lines.slice(range.startIndex, range.endIndex).map((line) => line.lineNumber),
      ),
    }),
    ...(context.resolverContext.signal !== undefined && { signal: context.resolverContext.signal }),
  };
  const contributions = await Promise.all(
    activeViews.map(async ({ registration }) => ({
      presenterId: registration.presenter.id,
      document: await registration.presenter.present(document, presentationContext),
    })),
  );
  const presented = mergeViewContributions(document, contributions);

  return { ...context, state: { ...state, text: presented } };
}

function viewName(view: string): string {
  const separator = view.indexOf(":");
  return separator < 0 ? view : view.slice(0, separator);
}

interface ReadViewWarnings {
  readonly ignored: readonly string[];
  readonly textOnly: readonly string[];
}

/** Reports unused views without changing source data or discarding native content. */
function withViewWarnings(result: ReadToolResult, requested: ReadViewWarnings): ReadToolResult {
  const messages: string[] = [];
  if (requested.ignored.length > 0) {
    messages.push(
      requested.ignored.length === 1
        ? `Unknown view ignored: ${requested.ignored[0]}. Remove it or choose a supported view from the views parameter.`
        : `Unknown views ignored: ${requested.ignored.join(", ")}. Remove these entries or choose supported views from the views parameter.`,
    );
  }
  if (result.isError !== true && result.content.some((block) => block.type !== "text")) {
    for (const view of requested.textOnly) {
      messages.push(
        `View not applied: ${view} requires text. Read a text source to use ${viewName(view)}.`,
      );
    }
  }
  if (messages.length === 0 || result.details.viewWarnings !== undefined) return result;
  const note = messages.join("\n");
  const first = result.content[0];
  const content =
    result.content.length === 1 && first?.type === "text"
      ? [{ ...first, text: `${note}\n${first.text}` }]
      : [{ type: "text" as const, text: note }, ...result.content];
  return {
    ...result,
    content,
    details: {
      ...result.details,
      ...(requested.ignored.length === 0 ? {} : { ignoredViews: requested.ignored }),
      viewWarnings: messages,
    },
  };
}

function mergeViewContributions(
  base: TextDocument,
  contributions: readonly ViewContribution[],
): TextDocument {
  let lines = base.lines;

  for (const contribution of contributions) {
    assertPresentationOnly(base, contribution);
    lines = lines.map((line, index) =>
      mergePresentedLine(
        requiredValue(base.lines[index]),
        line,
        requiredValue(contribution.document.lines[index]),
      ),
    );
  }

  const references = [
    ...new Map(
      [base, ...contributions.map((contribution) => contribution.document)]
        .flatMap((document) => document.references ?? [])
        .map((reference) => [reference.value, reference]),
    ).values(),
  ];
  return {
    ...base,
    lines,
    ...(references.length === 0 ? {} : { references }),
  };
}

function assertPresentationOnly(base: TextDocument, contribution: ViewContribution): void {
  const presented = contribution.document;

  if (
    presented.source !== base.source ||
    presented.content !== base.content ||
    presented.lines.length !== base.lines.length
  ) {
    throw new Error(`Text presenter ${contribution.presenterId} changed canonical text`);
  }

  for (const [index, line] of presented.lines.entries()) {
    const baseLine = requiredValue(base.lines[index]);

    if (
      line.lineNumber !== baseLine.lineNumber ||
      line.content !== baseLine.content ||
      line.lineEnding !== baseLine.lineEnding
    ) {
      throw new Error(`Text presenter ${contribution.presenterId} changed canonical text`);
    }
  }
}

function mergePresentedLine(base: TextLine, current: TextLine, contribution: TextLine): TextLine {
  const presentation = mergeLinePresentation(
    base.presentation,
    current.presentation,
    contribution.presentation,
  );
  const metadata = mergeLineMetadata(base.metadata, current.metadata, contribution.metadata);

  const anchors =
    contribution.anchors === undefined
      ? current.anchors
      : [...new Set([...(current.anchors ?? []), ...contribution.anchors])];
  if (
    presentation === current.presentation &&
    metadata === current.metadata &&
    anchors === current.anchors
  ) {
    return current;
  }

  return {
    ...current,
    ...(presentation !== undefined && { presentation }),
    ...(metadata !== undefined && { metadata }),
    ...(anchors !== undefined && { anchors }),
  };
}

function mergeLinePresentation(
  base: TextLinePresentation | undefined,
  current: TextLinePresentation | undefined,
  contribution: TextLinePresentation | undefined,
): TextLinePresentation | undefined {
  if (contribution === base) {
    return current;
  }

  const prefix = mergePresentedText(base?.prefix, current?.prefix, contribution?.prefix);
  const suffix = mergePresentedText(base?.suffix, current?.suffix, contribution?.suffix);
  const before = mergePresentedRows(base?.before, current?.before, contribution?.before);
  const after = mergePresentedRows(base?.after, current?.after, contribution?.after);
  const marker = contribution?.marker === base?.marker ? current?.marker : contribution?.marker;

  if (
    prefix === current?.prefix &&
    suffix === current?.suffix &&
    before === current?.before &&
    after === current?.after &&
    marker === current?.marker
  ) {
    return current;
  }

  return {
    ...current,
    ...(prefix !== undefined && { prefix }),
    ...(suffix !== undefined && { suffix }),
    ...(before !== undefined && { before }),
    ...(after !== undefined && { after }),
    ...(marker !== undefined && { marker }),
  };
}

function mergePresentedText(
  base: string | undefined,
  current: string | undefined,
  contribution: string | undefined,
): string | undefined {
  if (contribution === base) {
    return current;
  }

  const baseText = base ?? "";
  const currentText = current ?? "";
  const contributionText = contribution ?? "";

  if (baseText.length > 0 && contributionText.startsWith(baseText)) {
    return `${currentText}${contributionText.slice(baseText.length)}`;
  }

  if (baseText.length > 0 && contributionText.endsWith(baseText)) {
    return `${contributionText.slice(0, -baseText.length)}${currentText}`;
  }

  return `${currentText}${contributionText}`;
}

function mergePresentedRows(
  base: readonly PresentedTextRow[] | undefined,
  current: readonly PresentedTextRow[] | undefined,
  contribution: readonly PresentedTextRow[] | undefined,
): readonly PresentedTextRow[] | undefined {
  if (contribution === base) {
    return current;
  }

  const baseRows = base ?? [];
  const currentRows = current ?? [];
  const contributionRows = contribution ?? [];

  if (startsWithRows(contributionRows, baseRows)) {
    return [...currentRows, ...contributionRows.slice(baseRows.length)];
  }

  if (endsWithRows(contributionRows, baseRows)) {
    return [
      ...contributionRows.slice(0, contributionRows.length - baseRows.length),
      ...currentRows,
    ];
  }

  return [...currentRows, ...contributionRows];
}

function startsWithRows(
  rows: readonly PresentedTextRow[],
  prefix: readonly PresentedTextRow[],
): boolean {
  return (
    prefix.length > 0 &&
    prefix.length <= rows.length &&
    prefix.every((row, index) => rows[index] === row)
  );
}

function endsWithRows(
  rows: readonly PresentedTextRow[],
  suffix: readonly PresentedTextRow[],
): boolean {
  const offset = rows.length - suffix.length;
  return (
    suffix.length > 0 && offset >= 0 && suffix.every((row, index) => rows[offset + index] === row)
  );
}

function mergeLineMetadata(
  base: TextLine["metadata"],
  current: TextLine["metadata"],
  contribution: TextLine["metadata"],
): TextLine["metadata"] {
  if (contribution === base || contribution === undefined) {
    return current;
  }

  const additions = Object.fromEntries(
    Object.entries(contribution).filter(([key, value]) => base?.[key] !== value),
  );

  return Object.keys(additions).length === 0 ? current : { ...current, ...additions };
}

async function runPostReadHandlers(
  initialContext: ReadPipelineContext,
  handlers: readonly RegisteredHandler[],
): Promise<ReadStageOutcome> {
  const postHandlers = handlers.filter(({ registration }) => registration.stage === "post-read");
  const outcomes = await Promise.all(
    postHandlers.map((registered) =>
      invokeHandler(
        registered.registration.handler,
        initialContext,
        registered.pluginId,
        "post-read",
      ),
    ),
  );

  for (const outcome of outcomes) {
    if (outcome.kind === "return") return outcome;
  }

  let result = initialContext.result;
  for (const outcome of outcomes) {
    if (outcome.kind === "return" || outcome.transform === undefined) continue;
    if (result === undefined) throw new Error("Post-read transform requires a read result");
    result = outcome.transform(result);
  }

  return {
    kind: "continue",
    context: result === undefined ? initialContext : { ...initialContext, result },
  };
}

async function invokeHandler(
  handler: (context: ReadPipelineContext) => ReadStageOutcome | Promise<ReadStageOutcome>,
  context: ReadPipelineContext,
  pluginId: string,
  stage: ReadPipelineStage,
): Promise<ReadStageOutcome> {
  try {
    return await handler(context);
  } catch (error) {
    return {
      kind: "return",
      result: failureResult({
        code: "PIPELINE_FAILED",
        ...(context.state?.source === undefined
          ? context.result?.details.source === undefined
            ? {}
            : { source: context.result.details.source }
          : { source: context.state.source }),
        pluginId,
        stage,
        message: `Plugin ${pluginId} failed during ${stage}`,
        cause: error,
      }),
    };
  }
}

function matchesReadState(
  registration: Extract<ReadHandlerRegistration, { readonly stage: "read" }>,
  state: ReadState,
): boolean {
  return (
    (registration.when.resolvedBy === "any" || registration.when.resolvedBy === state.resolvedBy) &&
    (registration.when.contentKind === "any" || registration.when.contentKind === state.contentKind)
  );
}

function validateContributions(
  pluginId: string,
  incomingResolvers: readonly ResourceResolverRegistration[],
  incomingHandlers: readonly ReadHandlerRegistration[],
  registeredResolvers: readonly RegisteredResolver[],
  registeredHandlers: readonly RegisteredHandler[],
): void {
  const resolverIds = new Set(registeredResolvers.map(({ resolver }) => resolver.id));

  for (const registration of incomingResolvers) {
    if (!isResourceResolverRegistration(registration)) {
      throw new TypeError(`Plugin ${pluginId} provided an invalid resource resolver`);
    }

    if (resolverIds.has(registration.resolver.id)) {
      throw new Error(`Resource resolver ${registration.resolver.id} is already registered`);
    }

    resolverIds.add(registration.resolver.id);
  }

  const stages = new Set(
    registeredHandlers
      .filter((handler) => handler.pluginId === pluginId)
      .map((handler) => handler.registration.stage),
  );

  for (const registration of incomingHandlers) {
    if (!isReadHandlerRegistration(registration)) {
      throw new TypeError(`Plugin ${pluginId} provided an invalid read handler`);
    }

    if (stages.has(registration.stage)) {
      throw new Error(`Plugin ${pluginId} already handles ${registration.stage}`);
    }

    stages.add(registration.stage);
  }
}

function validateFragmentRegistrations(
  pluginId: string,
  incoming: readonly FragmentResolverRegistration[],
  registered: readonly RegisteredFragment[],
): void {
  const ids = new Set(registered.map(({ registration }) => registration.id));

  for (const registration of incoming) {
    if (!isFragmentResolverRegistration(registration)) {
      throw new TypeError(`Plugin ${pluginId} provided an invalid fragment resolver`);
    }

    if (ids.has(registration.id)) {
      throw new Error(`Fragment resolver ${registration.id} is already registered`);
    }

    ids.add(registration.id);
  }
}
function appendErrorMessage(message: string, cause: unknown): string {
  if (!(cause instanceof Error) || cause.message.length === 0) {
    return message;
  }

  return `${message}: ${cause.message}`;
}
