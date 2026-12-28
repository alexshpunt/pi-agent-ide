import {
  type AgentContent,
  type ImageContent,
  isResourceResolver,
  type ResourceResolver,
  type ResourceResolverContext,
  type TextContent,
} from "pi-agent-resource";
import { Type } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";

import type { ToolDefinition, TruncationResult } from "@earendil-works/pi-coding-agent";
import type {
  TextDocument,
  TextLine,
  TextLinePresentation,
  TextLinePresenter,
  TextTargetResolver,
} from "pi-agent-text";

export type ReadPipelineStage = "pre-read" | "read" | "post-read";

export type ReadContentKind = "text" | "other";

export interface ReadRequest {
  readonly path?: string;
  readonly offset?: number;
  readonly limit?: number;
  /** Requested presentation views; without them text reads return raw content. */
  readonly views?: readonly string[];
}

export interface ReadFailure {
  readonly code:
    | "FRAGMENT_FAILED"
    | "INVALID_REQUEST"
    | "INVALID_RESOLVER_RESULT"
    | "INVALID_RESOURCE_CONTENT"
    | "NO_FRAGMENT_RESOLVER"
    | "NO_RESOLVER"
    | "PIPELINE_FAILED"
    | "READ_FAILED"
    | "RESOLVE_FAILED"
    | "UNSUPPORTED_CAPABILITY"
    | "UNSUPPORTED_CONTENT"
    | "UNSUPPORTED_RANGE";
  readonly source?: string;
  readonly resolverId?: string;
  readonly pluginId?: string;
  readonly stage?: ReadPipelineStage;
  readonly message: string;
  readonly cause?: unknown;
  /** A next Read call for this failure, offered without executing it. */
  readonly retry?: ReadRequest;
  /** Ranked exact paths offered as hints, never read automatically. */
  readonly candidates?: readonly { readonly path: string }[];
}

export type ReadResultRenderer = NonNullable<ToolDefinition["renderResult"]>;
export type ReadCallRenderer = NonNullable<ToolDefinition["renderCall"]>;

export interface ResourceResolverRegistration {
  /** One address of this source. The description of Read shows it to the model. */
  readonly example?: string;
  /** Offers recovery hints after this resolver fails to resolve or read a source. */
  readonly recoverFailure?: (
    failure: ReadFailure,
    context: ResourceResolverContext,
  ) => Promise<ReadFailure["candidates"]>;
  readonly resolver: ResourceResolver;
  /** Selects a resolver-specific call header before resource resolution. */
  readonly matchesCall?: (source: string) => boolean;
  /** Renders only the read call header; result rendering remains independent. */
  readonly renderCall?: ReadCallRenderer;
  readonly priority?: number;
  readonly renderResult?: ReadResultRenderer;
  readonly preserveTruncatedOutput?: boolean;
}

export interface TextTargetResolverRegistration {
  readonly resolver: TextTargetResolver;
  readonly priority?: number;
}

/** Input for resolving the anchor fragment of an anchored read source. */
export interface ReadFragmentContext {
  readonly source: string;
  readonly fragment: string;
  readonly text: TextDocument;
  readonly cwd: string;
  readonly signal?: AbortSignal;
}

/** One fragment resolver's outcome for an anchored read. */
export type ReadFragmentResolution =
  | { readonly kind: "resolved"; readonly originLine: number }
  | { readonly kind: "not-handled" }
  | {
      readonly kind: "failed";
      readonly message: string;
      /** Suggested source or source#anchor to read with the anchors view. */
      readonly retryPath?: string;
    };

export interface FragmentResolverRegistration {
  readonly id: string;
  readonly priority?: number;
  resolve(context: ReadFragmentContext): ReadFragmentResolution | Promise<ReadFragmentResolution>;
}

/**
 * One named presentation view. A view collects line annotations (prefixes, suffixes,
 * extra rows) that the read output shows only when the request lists the view name.
 * Several plugins may contribute presenters under one view name.
 */
export interface ReadViewRegistration {
  readonly view: string;
  /** Text views require source lines; native handlers may register views for any content. */
  readonly contentKind?: "text" | "any";
  /** Requested views whose complete presentation this view already provides. */
  readonly includes?: readonly string[];
  /**
   * The result of this view shows lines outside the requested offset and limit, so the other
   * views present the whole document rather than the requested range.
   */
  readonly showsLinesOutsideRange?: boolean;
  readonly presenter: TextLinePresenter;
  readonly priority?: number;
}

export type ReadTextLinePresentation = TextLinePresentation;

export type ReadTextLine = TextLine;

export type ReadTextSnapshot = TextDocument;

interface ReadStateBase {
  readonly source: string;
  readonly resolvedBy: string;
  /** Entry names of a directory listing; directory names end with `/`. */
  readonly entries?: readonly string[];
  readonly preserveTruncatedOutput: boolean;
  readonly textMode: "final" | "normal";
}

export interface ReadTextState extends ReadStateBase {
  readonly content: readonly [TextContent];
  readonly contentKind: "text";
  readonly text: ReadTextSnapshot;
}

export interface ReadNativeState extends ReadStateBase {
  readonly content: AgentContent;
  readonly contentKind: "other";
  readonly text?: never;
}

export type ReadState = ReadTextState | ReadNativeState;

export interface ReadPipelineContext {
  /** A selection/anchor acquires its source internally but does not expose the complete source to transformations. */
  readonly inputScope?: "source" | "selection";
  /** Original UTF-8 file snapshot from this acquisition. Derived-view handlers clear it, even when their output matches the source. */
  readonly sourceText?: string;
  /** Original strict selection handle; surrounding Read lines do not widen its authority. */
  readonly sourceTarget?: string;
  /** Data execution keeps full requested content; presentation handlers must not compact it. */
  readonly audience?: "agent" | "script";
  /**
   * `none` when another tool, such as a Codemode script, issued the call: its text stays whole
   * instead of fitting the model's output budget, so handlers must not compact it.
   */
  readonly outputLimit?: "model" | "none";
  readonly request: ReadRequest;
  readonly resolverContext: ResourceResolverContext;
  readonly state?: ReadState;
  readonly result?: ReadToolResult;
}

export interface UnsupportedContentBlockDetail {
  readonly index: number;
  readonly kind: string;
}

export interface UnsupportedContentDetails {
  readonly unsupportedContentBlocks?: readonly [
    UnsupportedContentBlockDetail,
    ...UnsupportedContentBlockDetail[],
  ];
}

export interface ReadResultDetails extends UnsupportedContentDetails {
  /** Diagnostic readiness shown separately from canonical source lines. */
  readonly diagnosticStatus?: string;
  /** Explicit diagnostic checks; completed empty reports need no content panel. */
  readonly diagnosticCheck?: {
    readonly complete: boolean;
    readonly count: number;
    readonly sources: readonly string[];
  };
  readonly byteOffset?: number;
  readonly byteLength?: number;
  readonly totalBytes?: number;
  /** Every selected target result for script reads spanning multiple resources or ranges. */
  readonly resources?: readonly ReadToolResult[];
  readonly source?: string;
  readonly resolvedBy?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly totalLines?: number;
  readonly truncation?: TruncationResult;
  readonly temporarySource?: string;
  /** Exact appended notice, outside the useful-output budget. */
  readonly outputNotice?: string;
  readonly lines?: readonly ReadTextLine[];
  /** The text ends with the display marker line of a source without a final line break. */
  readonly noFinalLineBreak?: boolean;
  /** Requested view names that no registration backed; they were ignored. */
  readonly ignoredViews?: readonly string[];
  /** Situational presentation messages, kept outside source lines and script data. */
  readonly viewWarnings?: readonly string[];
  readonly failure?: ReadFailure;
}

/** Plain selected source data for computation, separate from formatted tool content. */
export type ReadScriptData =
  | {
      readonly kind: "bytes";
      readonly source: string;
      readonly byteOffset: number;
      readonly byteLength: number;
      readonly totalBytes: number;
      readonly bytes: readonly number[];
      readonly truncated?: boolean;
    }
  | {
      readonly kind: "text";
      /** Digest of the raw file snapshot from which this selection was taken. Not published. */
      readonly fileDigest?: string;
      /** Strict source-window handle, independent of preview truncation. */
      readonly target?: string;
      readonly source: string;
      /** Original text of the selected lines, including every line ending. */
      readonly content: string;
      /** The selected lines as the requested views present them; absent without a presentation. */
      readonly presented?: string;
      /** Entry names of a directory listing; directory names end with `/`. */
      readonly entries?: readonly string[];
      readonly lines: readonly ReadTextLine[];
      readonly startLine: number;
      readonly endLine: number;
      readonly references?: readonly {
        readonly value: string;
        readonly kind: string;
        readonly state?: string;
      }[];
      readonly totalLines: number;
    }
  | {
      readonly kind: "native";
      readonly source: string;
      readonly blocks: readonly AgentContent[number][];
    }
  | {
      readonly kind: "resources";
      readonly source?: string;
      readonly resources: readonly ReadScriptData[];
    };
export interface ReadToolResult {
  readonly structuredContent?: AgentToolResult<ReadResultDetails>["structuredContent"];
  /** Canonical adapter data; never reconstructed from rendered text or stored in renderer details. */
  readonly script?: ReadScriptData;
  readonly content: (TextContent | ImageContent)[];
  readonly details: ReadResultDetails;
  readonly isError?: boolean;
}

export type ReadStageOutcome =
  | {
      readonly kind: "continue";
      readonly context: ReadPipelineContext;
      /**
       * Post-read handlers inspect the same base result concurrently. Return a pure
       * decoration here; transforms apply in registration order, unless a handler
       * returns a final result. Context changes are ignored during post-read.
       */
      readonly transform?: (result: ReadToolResult) => ReadToolResult;
    }
  | { readonly kind: "return"; readonly result: ReadToolResult };

export type ReadPreReadHandler = ReadPipelineHandler;

export type ReadHandler = ReadPipelineHandler;

export type ReadPostReadHandler = ReadPipelineHandler;

export type ReadPipelineHandler = (
  context: ReadPipelineContext,
) => ReadStageOutcome | Promise<ReadStageOutcome>;

export interface ReadHandlerWhen {
  readonly resolvedBy: string;
  readonly contentKind: "text" | "any";
}

export type ReadHandlerRegistration =
  | { readonly stage: "pre-read"; readonly handler: ReadPreReadHandler }
  | { readonly stage: "read"; readonly when: ReadHandlerWhen; readonly handler: ReadHandler }
  | { readonly stage: "post-read"; readonly handler: ReadPostReadHandler };

export type PromptDescriptionSource = string | (() => string | undefined);

/** Source and view syntax attached to the matching Read parameter. Callbacks are evaluated for each schema snapshot; undefined omits that contribution. */
export type ReadParameterDescriptions = {
  readonly [Parameter in keyof ReadRequest]?: PromptDescriptionSource;
};

/** Remaining text budget for a format-aware view of already-read data. */
export interface ReadOutputBudget {
  readonly maxBytes: number;
  readonly maxLines: number;
}
/** Reduces presentation without reading a newer snapshot or changing script data. */
export type ReadOutputReducer = (
  result: ReadToolResult,
  context: ResourceResolverContext,
  budget: ReadOutputBudget,
) => Promise<ReadToolResult | undefined>;
/** A resolved Resource access check that runs before Resource.read(). */
export interface ReadResourceGuardEvent {
  readonly requestedSource: string;
  readonly resourceSource: string;
  readonly resolvedBy: string;
  readonly cwd: string;
  readonly request: ReadRequest;
  readonly audience: "agent" | "script";
  readonly signal?: AbortSignal;
}
export type ReadResourceGuardOutcome =
  | { readonly kind: "accepted" }
  | { readonly kind: "rejected"; readonly reason: string };
export interface ReadResourceGuardRegistration {
  readonly id: string;
  readonly guard: (
    event: ReadResourceGuardEvent,
  ) => ReadResourceGuardOutcome | Promise<ReadResourceGuardOutcome>;
}

/** One Resource that a successful Read tool call returned. */
export interface ReadCompletionEvent {
  /** The Read tool call. A call issued by another tool has an ID such as `<parent id>/<n>`. */
  readonly toolCallId: string;
  readonly cwd: string;
  /** Another tool, such as a Codemode script, issued the call. */
  readonly nested: boolean;
  /** The `path` of the request as the caller wrote it: a relative path, a handle or an address. */
  readonly requestedSource: string;
  /** The Resource that was read, such as the absolute path of a file. */
  readonly resourceSource: string;
  readonly resolvedBy: string;
  readonly request: ReadRequest;
  /** The text lines the result shows; absent for bytes, images and other content. */
  readonly text?: {
    readonly startLine: number;
    readonly endLine: number;
    readonly totalLines: number;
    /** The result shows every line of the Resource, without truncation. */
    readonly complete: boolean;
  };
}

/** Observes successful Read tool calls. A listener cannot change the result; its errors are ignored. */
export type ReadCompletionListener = (event: ReadCompletionEvent) => void | Promise<void>;

export interface ReadToolPluginApi {
  /** Observes each Resource that a successful Read tool call returns, not internal reads by other tools. */
  onDidRead(listener: ReadCompletionListener): void;
  /** Registers a format-aware reducer shared by read and composed output. */
  addOutputReducer(reducer: ReadOutputReducer): void;
  /** Attempts a compact presentation from the recorded snapshot without rereading its source. */
  reduceOutput(
    result: ReadToolResult,
    context: ResourceResolverContext,
    budget: ReadOutputBudget,
  ): Promise<ReadToolResult | undefined>;
  /** Stores complete output for follow-up read access until this runtime is disposed. */
  saveTemporary(text: string): Promise<string>;
  /** Sets the saver used before the shared text budget truncates a Read result. */
  setOutputSaver(saver: (text: string) => Promise<string>): void;
  /** Run a focused operation through the Read pipeline without advertising a Read source. */
  readWith(
    resolver: ResourceResolver,
    request: ReadRequest,
    context: ResourceResolverContext,
    audience?: "agent" | "script",
  ): Promise<ReadToolResult>;
  /** Executes the shared pipeline; script results are not clipped to the agent output budget. */
  read(
    request: ReadRequest,
    context: ResourceResolverContext,
    audience?: "agent" | "script",
  ): Promise<ReadToolResult>;
  addResolver(registration: ResourceResolverRegistration): void;
  addTargetResolver(registration: TextTargetResolverRegistration): void;
  addHandler(registration: ReadHandlerRegistration): void;
  /** Registers a fail-closed check over resolved Resources before their content is read. */
  addResourceGuard(registration: ReadResourceGuardRegistration): void;
  /** Registers a named view whose presenter runs when a request lists the view. */
  addView(registration: ReadViewRegistration): void;
  addFragmentResolver(registration: FragmentResolverRegistration): void;
  /** Adds one parameter-description map per plugin. This documents capabilities without changing validation or registering them. */
  describe(descriptions: ReadParameterDescriptions): void;

  /** Adds an operational rule to the read tool's system-prompt guidelines. */
  addPromptGuideline(guideline: PromptDescriptionSource): void;
}

const functionSchema = Type.Function([], Type.Unknown());
const resourceResolverRegistrationSchema = Type.Object({
  resolver: Type.Unknown(),
  matchesCall: Type.Optional(functionSchema),
  renderCall: Type.Optional(functionSchema),
  priority: Type.Optional(Type.Number()),
  renderResult: Type.Optional(functionSchema),
  preserveTruncatedOutput: Type.Optional(Type.Boolean()),
});
const textTargetResolverRegistrationSchema = Type.Object({
  resolver: Type.Unknown(),
  priority: Type.Optional(Type.Number()),
});
const fragmentResolverRegistrationSchema = Type.Object({
  id: Type.String({ pattern: "\\S" }),
  priority: Type.Optional(Type.Number()),
  resolve: functionSchema,
});
const viewRegistrationSchema = Type.Object({
  view: Type.String({ pattern: "\\S" }),
  contentKind: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("any")])),
  includes: Type.Optional(Type.Array(Type.String({ pattern: "\\S" }))),
  showsLinesOutsideRange: Type.Optional(Type.Boolean()),
  presenter: Type.Object({ id: Type.String(), present: functionSchema }),
  priority: Type.Optional(Type.Number()),
});
const readHandlerWhenSchema = Type.Object({
  resolvedBy: Type.String({ pattern: "\\S" }),
  contentKind: Type.Union([Type.Literal("text"), Type.Literal("any")]),
});
const readHandlerRegistrationSchema = Type.Union([
  Type.Object({ stage: Type.Literal("pre-read"), handler: functionSchema }),
  Type.Object({
    stage: Type.Literal("read"),
    when: readHandlerWhenSchema,
    handler: functionSchema,
  }),
  Type.Object({ stage: Type.Literal("post-read"), handler: functionSchema }),
]);

export function isTextTargetResolverRegistration(
  value: unknown,
): value is TextTargetResolverRegistration {
  if (!Value.Check(textTargetResolverRegistrationSchema, value)) return false;
  const registration = value as { resolver?: unknown };
  const resolver = registration.resolver as { id?: unknown; tryResolve?: unknown };
  return (
    typeof resolver.id === "string" &&
    resolver.id.length > 0 &&
    typeof resolver.tryResolve === "function" &&
    (!("priority" in registration) || typeof registration.priority === "number")
  );
}

export function isResourceResolverRegistration(
  value: unknown,
): value is ResourceResolverRegistration {
  if (!Value.Check(resourceResolverRegistrationSchema, value)) {
    return false;
  }

  const registration = value as Record<PropertyKey, unknown>;

  if (!isResourceResolver(registration.resolver)) {
    return false;
  }

  return (
    registration.resolver.id !== "any" &&
    (!("priority" in registration) || typeof registration.priority === "number") &&
    (!("matchesCall" in registration) || typeof registration.matchesCall === "function") &&
    (!("renderCall" in registration) || typeof registration.renderCall === "function") &&
    "matchesCall" in registration === "renderCall" in registration &&
    (!("renderResult" in registration) || typeof registration.renderResult === "function")
  );
}

export function isReadHandlerRegistration(value: unknown): value is ReadHandlerRegistration {
  return Value.Check(readHandlerRegistrationSchema, value);
}

export function isReadViewRegistration(value: unknown): value is ReadViewRegistration {
  return Value.Check(viewRegistrationSchema, value);
}

export function isFragmentResolverRegistration(
  value: unknown,
): value is FragmentResolverRegistration {
  return Value.Check(fragmentResolverRegistrationSchema, value);
}

export function isReadFragmentResolution(value: unknown): value is ReadFragmentResolution {
  if (!isRecord(value)) {
    return false;
  }

  if (value.kind === "not-handled") {
    return true;
  }

  if (value.kind === "failed") {
    return (
      typeof value.message === "string" &&
      value.message.length > 0 &&
      (value.retryPath === undefined ||
        (typeof value.retryPath === "string" && value.retryPath.length > 0))
    );
  }

  return value.kind === "resolved" && typeof value.originLine === "number";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export { readParameters, readRequestOf } from "#src/api/read-parameters.ts";
export { createReadResultTargetHandler } from "#src/core/tools/read/result-target.ts";
export {
  readDataSchema,
  readOutputSchema,
  structuredRead,
} from "#src/core/tools/read/structured-result.ts";
