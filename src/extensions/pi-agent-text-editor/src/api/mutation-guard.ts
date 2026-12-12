export type {
  AfterDeleteEvent,
  BeforeDeleteEvent,
  DeleteCompletionListener,
  DeleteGuardRegistration,
} from "./delete-guard.ts";
import type { TextEditIntent } from "#src/api/edit-completion.ts";
import type { AppliedTextChange } from "#src/core/text-change-engine.ts";
export type { AppliedTextChange } from "#src/core/text-change-engine.ts";
import type { TextDocument } from "pi-agent-text";

export interface TextMutationPlanResource {
  readonly source: string;
  readonly existed: boolean;
  /** True when the regular file will no longer exist; false for a saved empty file. */
  readonly deleted: boolean;
  readonly before: TextDocument;
  readonly after: TextDocument;
  readonly changes: readonly AppliedTextChange[];
  /** Whole-file binary snapshots. Text documents are empty when this field is present. */
  readonly binary?: { readonly before: Uint8Array; readonly after: Uint8Array };
}

export interface TextMutationPlan {
  readonly resources: readonly TextMutationPlanResource[];
}

/** The identity and existence state of one planned file mutation, without file contents. */
export type TextMutationPathPlanResource = Pick<
  TextMutationPlanResource,
  "source" | "existed" | "deleted"
>;

/** A complete directory mutation plan for policies that only inspect file paths and state. */
export interface TextMutationPathPlan {
  readonly resources: readonly TextMutationPathPlanResource[];
}

export interface TextMutationGuardRejection {
  readonly code: string;
  readonly reason: string;
  readonly message: string;
  readonly annotation?: Readonly<Record<string, unknown>>;
  readonly effect: "not-applied";
}

export type TextMutationGuardOutcome =
  | { readonly kind: "accepted" }
  | { readonly kind: "rejected"; readonly rejection: TextMutationGuardRejection };

export interface TextMutationGuardContext {
  readonly cwd: string;
  readonly intent?: TextEditIntent;
  readonly toolCallId?: string;
  readonly signal?: AbortSignal;
}

export interface TextMutationGuardRegistration {
  readonly id: string;
  /**
   * Optional equivalent policy for directory transfers, when only paths and existence matter.
   * It must return the same decision as guard for the same complete plan. When every guard
   * supplies this callback, the editor avoids retaining file contents in the plan.
   */
  readonly directoryGuard?: (
    plan: TextMutationPathPlan,
    context: TextMutationGuardContext,
  ) => TextMutationGuardOutcome | Promise<TextMutationGuardOutcome>;
  readonly guard: (
    plan: TextMutationPlan,
    context: TextMutationGuardContext,
  ) => TextMutationGuardOutcome | Promise<TextMutationGuardOutcome>;
}
