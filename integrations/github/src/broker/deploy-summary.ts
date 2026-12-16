export type DeployNoticeStatus = "failed" | "skipped";
/** Missing status is an older worker's failure notification. */
export function deployNoticeKind(status?: DeployNoticeStatus): "red" | "skipped" {
  return status === "skipped" ? "skipped" : "red";
}

/** Summarize the outcome for the manager receiving the deploy report. */
export function deploySummary(
  status: DeployNoticeStatus,
  repository: string,
  branch: string,
  skippedReason?: string,
): string {
  return status === "skipped" && skippedReason
    ? `Deploy skipped: ${skippedReason}`
    : `Deploy ${status}: ${repository} ${branch}`;
}
