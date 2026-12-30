import type { AppliedTextChange } from "#src/core/changes-between.ts";

export type { AppliedTextChange };

/** Observed formatter outcome; it does not imply diagnostics or tests passed. */
export interface MutationFormatting {
  readonly status:
    | "disabled"
    | "unavailable"
    | "skipped-syntax"
    | "skipped-style"
    | "unchanged"
    | "changed"
    | "failed"
    | "not-reported"
    | "deferred";
  readonly formatter?: string;
}

/** Plain-text, per-file status shown beside diff counts and retained in history. */
export interface MutationDiffStatus {
  /**
   * Completion-hook feedback (`after-edit`) and statuses of the edit itself (`pre-edit`), such as
   * a symbol text fallback, stay visible in compact Write receipts and script results, unlike
   * display-only checks.
   */
  readonly origin?: "after-edit" | "pre-edit";
  /** Formatter identity allows multi-file summaries without parsing display text. */
  readonly formatter?: string;
  /** Observed formatter state for this label, kept distinct from file edit counts. */
  readonly formattingStatus?: MutationFormatting["status"];
  readonly text: string;
  readonly tone?: "muted" | "success" | "warning" | "error";
}

/** One file or text that a call saved, for the person. */
export interface SavedChange {
  readonly path: string;
  readonly created: boolean;
  readonly before: string;
  /** The text after the formatter. */
  readonly after: string;
  /** What the script itself changed, before the formatter. */
  readonly changes: readonly AppliedTextChange[];
  readonly formatting: MutationFormatting;
  /** In the order of the post-edit handlers. */
  readonly diffStatuses: readonly MutationDiffStatus[];
}

export interface MutationDetails {
  readonly effect?: "applied" | "not-applied";
  readonly results?: readonly SavedChange[];
}
