/** Outcome of one worktree's questions. */
export interface WorktreeResult {
  readonly worktree: string;
  /** From the first request to the first workspace-symbol result, including startup and loading. */
  readonly firstResultMs: number;
  readonly queryMs: readonly number[];
  readonly diagnosticMs: readonly number[];
  readonly totalMs: number;
  /** Requests repeated because the server was still loading the project. */
  readonly loadingRetries: number;
  /** Hash of the normalized answers, equal when two runs gave the same answers. */
  readonly answersHash: string;
  readonly answers: unknown;
  peakRssBytes: number;
  steadyRssBytes: number;
}

/** What `cli.ts` writes to `result.json`. */
export interface RunResult {
  readonly variant: string;
  readonly merge: unknown;
  readonly managerOptions: unknown;
  readonly rootMode: string;
  readonly concurrent: boolean;
  readonly repository: string;
  readonly rustAnalyzerOptions: unknown;
  readonly worktrees: readonly WorktreeResult[];
  readonly perWorktreePeakMiB: Readonly<Record<string, number>>;
  readonly perWorktreeSteadyMiB: Readonly<Record<string, number>>;
  readonly totalPeakMiB: number;
  readonly totalSteadyMiB: number;
  readonly maxConcurrentServers: number;
  /** Requests that waited for a free server slot and asked again; 0 without limits. */
  readonly limitWaits: number;
  readonly minMemAvailableMiB: number;
  readonly durationMs: number;
  readonly failure?: string;
  /** Set when low memory made the run stop its servers; steady values then end at that point. */
  readonly memoryGuard?: string;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}
