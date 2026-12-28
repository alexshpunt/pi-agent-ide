import type { TextEditIntent } from "#src/api/edit-completion.ts";
import type { MutationDiffStatus } from "#src/api/mutation-result.ts";
import type { TextChange, TextChangeDocument } from "#src/core/text-change-engine.ts";
import type { ImageContent } from "pi-agent-resource";
import type { TextAnchor } from "pi-agent-text";
import type { Static, TSchema } from "typebox";

/** A rejected mutation input whose stable code is safe to expose to result renderers. */
export class TextMutationInputError extends Error {
  public constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export interface TextMutationChange extends TextChange {
  /** Selector fields that define this change when a tool has multiple selection roles. */
  readonly selectorFields?: readonly string[];
}

export interface TextMutationEdit {
  readonly changes: readonly TextMutationChange[];
  readonly action: "created" | "edited" | "overwritten";
  /** Notices from the selectors that produced this edit. */
  readonly selectorStatuses?: readonly MutationDiffStatus[];
  /** Indices of changes that produce live output targets; omit to select all, or use [] for removals. */
  readonly resultChanges?: readonly number[];
}

export interface TextMutation {
  /** Non-file action completed through this mutation invocation. */
  readonly semanticAction?: TextSemanticMutationResult;
  readonly edits: ReadonlyMap<string, TextMutationEdit>;
  readonly afterWrite?: () => void | Promise<void>;
}

/** The earliest offset where a paired closing match may begin. */
export interface PairedAnchorStart {
  readonly source: string;
  readonly offset: number;
}

export interface TextMutationContext {
  readonly cwd: string;
  readonly signal?: AbortSignal;
  readonly sourceDocument: TextChangeDocument;
  checkSpan?(span: {
    readonly source: string;
    readonly from: number;
    readonly to: number;
  }): Promise<void>;
  targetDocument(field: string): TextChangeDocument;
  sourceFor(field: string): string;
  documentFor(source: string): TextChangeDocument;
  resolveAnchors(
    field: string,
    start?: PairedAnchorStart,
  ): Promise<ReadonlyMap<string, TextAnchor>>;
  resolveAnchor(field: string): Promise<TextAnchor>;
}

export interface TextMutationSourceDescriptor {
  readonly field: string;
  readonly inherited?: boolean;
  readonly targets?: readonly TextMutationTargetSource[];
}

export interface TextMutationTargetSource {
  readonly field: string;
  readonly fallbackTo: string;
}

export interface TextMutationAnchorField {
  readonly field: string;
  readonly sourceField: string;
  readonly kinds: readonly string[];
  readonly optional?: boolean;
  /** Resolve only after the first range boundary is known. */
  readonly pairedEnd?: boolean;
  /** Values handled by the mutation itself instead of an anchor resolver. */
  readonly nonAnchorValues?: readonly string[];
}

/** Returns whether a supplied field value must be resolved as an anchor. */
export function isMutationAnchorValue(
  descriptor: TextMutationAnchorField,
  value: unknown,
): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    descriptor.nonAnchorValues?.includes(value) !== true
  );
}

/**
 * Returns call arguments without empty optional anchors. An empty selector is no anchor, so
 * models that send `""` for a selector they mean to omit get the omitted behavior.
 */
export function withoutEmptyOptionalAnchors<T extends Record<string, unknown>>(
  anchors: readonly TextMutationAnchorField[] | undefined,
  arguments_: T,
): T {
  const empty = (anchors ?? []).filter(
    ({ field, optional }) => optional === true && arguments_[field] === "",
  );
  if (empty.length === 0) return arguments_;
  const prepared: Record<string, unknown> = { ...arguments_ };
  for (const { field } of empty) delete prepared[field];
  return prepared as T;
}

/** A non-file effect performed through an existing text mutation tool. */
export interface TextSemanticMutationResult {
  /** Addressable resource created or changed by the action. */
  readonly source: string;
  /** Compact agent-facing outcome. */
  readonly summary: string;
  /** Structured receipt for standalone tools and native Codemode. */
  readonly data: Readonly<Record<string, unknown>>;
  /**
   * Plain JSON value that a Codemode script receives instead of the summary text.
   * The call then resolves with this value even when `data.ok` is false, so scripts branch on it without try/catch.
   */
  readonly script?: Readonly<Record<string, unknown>>;
  /**
   * Images shown to the model after the summary, such as before/after crops of an action's effect.
   * They stay out of result details; Codemode scripts still receive `script`.
   */
  readonly images?: readonly ImageContent[];
}

/** Handles one tool invocation after its current source and anchors are available. */
export interface TextSemanticMutationHandler {
  /** Select invocations owned by this handler without performing side effects. */
  readonly matches: (input: unknown) => boolean;
  /** Perform the non-file effect against the fresh source snapshot. */
  readonly execute: (
    context: TextMutationContext,
    input: unknown,
  ) => TextSemanticMutationResult | Promise<TextSemanticMutationResult>;
}
export interface DirectTextMutationContext {
  readonly cwd: string;
  readonly signal?: AbortSignal;
}

/** A mutation mode that owns its complete multi-resource transaction. */
export interface DirectTextMutationHandler {
  readonly matches: (input: unknown) => boolean;
  readonly execute: (
    context: DirectTextMutationContext,
    input: unknown,
  ) => TextSemanticMutationResult | Promise<TextSemanticMutationResult>;
}

export type TextMutationIntent = Exclude<TextEditIntent, "mixed">;

export interface TextMutationToolRegistration<TParameters extends TSchema = TSchema> {
  readonly name: string;
  readonly description: string;

  /** Short capability summary shown in Pi's Available tools list. */
  readonly promptSnippet?: string;
  /** Operational guidelines shown while this mutation tool is active. */
  readonly promptGuidelines?: readonly string[];
  readonly parameters: TParameters;
  readonly intent?: TextMutationIntent;
  readonly source: TextMutationSourceDescriptor;
  readonly anchors?: readonly TextMutationAnchorField[];
  readonly pair?: readonly [string, string];
  /** Reject invalid combinations before resolving sources or running a semantic edit. */
  readonly validateInput?: (input: Readonly<Record<string, unknown>>) => void;
  /** Execute a host transaction without opening one primary text resource. */
  readonly direct?: DirectTextMutationHandler;
  /** Whole-file operation used when the invocation contains no text selectors. */
  readonly wholeFileOperation?: "copy" | "move" | "delete";
  readonly mutate: (
    context: TextMutationContext,
    parameters: Static<TParameters>,
  ) => TextMutation | Promise<TextMutation>;
}

export type AnyTextMutationToolRegistration = TextMutationToolRegistration;

export type TextMutationToolListener = (registration: AnyTextMutationToolRegistration) => void;

export function assertTextMutationToolRegistration(value: AnyTextMutationToolRegistration): void {
  if (typeof value.name !== "string" || value.name.trim().length === 0) {
    throw new TypeError("Mutation tool name must be a non-empty string");
  }

  if (typeof value.description !== "string" || typeof value.mutate !== "function") {
    throw new TypeError(`Mutation tool ${value.name} has an invalid description or operation`);
  }

  if (
    value.direct !== undefined &&
    (typeof value.direct.matches !== "function" || typeof value.direct.execute !== "function")
  ) {
    throw new TypeError(`Mutation tool ${value.name} has an invalid direct operation`);
  }

  const intent: unknown = (value as { readonly intent?: unknown }).intent;

  if (intent !== undefined && intent !== "edit" && intent !== "restore") {
    throw new TypeError(`Mutation tool ${value.name} has an invalid intent`);
  }

  const properties = schemaProperties(value.parameters, value.name);
  assertProperty(properties, value.source.field, `${value.name} primary source`);
  const sourceFields = new Set([value.source.field]);

  for (const target of value.source.targets ?? []) {
    assertProperty(properties, target.field, `${value.name} target source`);

    if (!sourceFields.has(target.fallbackTo)) {
      throw new TypeError(
        `Mutation tool ${value.name} target ${target.field} has an unknown fallback ${target.fallbackTo}`,
      );
    }

    sourceFields.add(target.field);
  }

  const anchorFields = new Set<string>();

  for (const anchor of value.anchors ?? []) {
    assertProperty(properties, anchor.field, `${value.name} anchor`);

    if (!sourceFields.has(anchor.sourceField)) {
      throw new TypeError(
        `Mutation tool ${value.name} anchor ${anchor.field} has an unknown source ${anchor.sourceField}`,
      );
    }

    if (
      !Array.isArray(anchor.kinds) ||
      anchor.kinds.length === 0 ||
      anchor.kinds.some((kind) => typeof kind !== "string" || kind.trim().length === 0)
    ) {
      throw new TypeError(
        `Mutation tool ${value.name} anchor ${anchor.field} must accept non-empty kinds`,
      );
    }

    if (new Set(anchor.kinds).size !== anchor.kinds.length) {
      throw new TypeError(
        `Mutation tool ${value.name} anchor ${anchor.field} declares duplicate kinds`,
      );
    }

    if (
      anchor.nonAnchorValues !== undefined &&
      (anchor.nonAnchorValues.length === 0 ||
        anchor.nonAnchorValues.some((item) => typeof item !== "string" || item.length === 0))
    ) {
      throw new TypeError(
        `Mutation tool ${value.name} anchor ${anchor.field} must declare non-empty non-anchor values`,
      );
    }

    if (
      anchor.nonAnchorValues !== undefined &&
      new Set(anchor.nonAnchorValues).size !== anchor.nonAnchorValues.length
    ) {
      throw new TypeError(
        `Mutation tool ${value.name} anchor ${anchor.field} declares duplicate non-anchor values`,
      );
    }

    if (anchorFields.has(anchor.field)) {
      throw new TypeError(
        `Mutation tool ${value.name} declares anchor ${anchor.field} more than once`,
      );
    }

    anchorFields.add(anchor.field);
  }

  for (const field of value.pair ?? []) {
    if (!anchorFields.has(field)) {
      throw new TypeError(`Mutation tool ${value.name} pair field ${field} is not an anchor`);
    }
  }
}

export function mutationSource(
  registration: AnyTextMutationToolRegistration,
  parameters: Readonly<Record<string, unknown>>,
): string {
  const value = parameters[registration.source.field];
  return typeof value === "string" ? value : "";
}

function schemaProperties(schema: TSchema, name: string): Readonly<Record<string, unknown>> {
  const properties = (schema as { readonly properties?: unknown }).properties;

  if (typeof properties !== "object" || properties === null) {
    throw new TypeError(`Mutation tool ${name} parameters must be an object schema`);
  }

  return properties as Readonly<Record<string, unknown>>;
}

function assertProperty(
  properties: Readonly<Record<string, unknown>>,
  field: string,
  label: string,
): void {
  if (typeof field !== "string" || field.length === 0 || !(field in properties)) {
    throw new TypeError(`${label} field ${field} is not declared by its schema`);
  }
}
