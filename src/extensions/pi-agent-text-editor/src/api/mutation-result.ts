export {
  type AppliedTextChange,
  type DiagnosticHint,
  type EditDiagnosticLine,
  type EditFailureOptions,
  type FileChange,
  type FileError,
  type FileMutationBatchResult,
  type FileMutationData,
  FileMutationResult,
  FileRange,
  type GatePhase,
  type LintViolation,
  type MutationAnchor,
  type MutationFormatting,
  type MutationDiffStatus,
  type MutationOperationReceipt,
  type MutationSnapshot,
  type MutationResultPresentation,
  type StaleEditInfo,
  type StrictEditErrorCode,
  type SyntaxErrorSummary,
  type Warning,
} from "#src/core/mutation-result/file-mutation-result.ts";

export { NO_FINAL_LINE_BREAK } from "pi-agent-text";
export { type ChangedRange, computeChangedRanges } from "#src/core/mutation-result/diff.ts";
export {
  compactMutationReceipt,
  type CompactMutationReceipt,
} from "#src/core/mutation-result/compact-receipt.ts";
