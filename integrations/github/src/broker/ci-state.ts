/** A completed workflow run, normalized at the API boundary. State is scoped to one repository and branch. */
export interface CiJob {
  name: string;
  conclusion: string | null;
}

export interface CiRun {
  workflowId: string;
  runId: number;
  runAttempt: number;
  createdAt: string;
  event: string;
  status: string;
  conclusion: string | null;
  headSha: string;
  jobs: CiJob[];
}

export interface CiFailure {
  workflowId: string;
  name: string;
}

export interface CiState {
  status: "unknown" | "green" | "red";
  /** Most recent eligible completed run of each workflow. */
  workflows: CiRun[];
}

export interface CiTransition {
  kind: "red" | "green";
  failures: CiFailure[];
  newFailures: CiFailure[];
}

export interface CiReconciliation {
  state: CiState;
  transition: CiTransition | null;
}

export function emptyCiState(): CiState {
  return { status: "unknown", workflows: [] };
}

/** The stand-in workflow of receiver deploys, whose runs GitHub does not list. */
export const deployWorkflowId = -1;

const failingConclusions = new Set(["failure", "timed_out", "startup_failure"]);
const passingConclusions = new Set(["success"]);
/** A run that did nothing on purpose does not speak against its commit. */
const harmlessConclusions = new Set(["skipped", "neutral"]);

function eligible(run: CiRun): boolean {
  return (
    run.event === "push" &&
    run.status === "completed" &&
    run.conclusion !== null &&
    (failingConclusions.has(run.conclusion) || passingConclusions.has(run.conclusion))
  );
}

/** Whether `a` is the later run: by creation, which follows the pushes, then by attempt. */
export function newer(a: CiRun, b: CiRun): boolean {
  if (a.runId === b.runId) return a.runAttempt > b.runAttempt;
  const timeOrder = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  return timeOrder === 0 || Number.isNaN(timeOrder) ? a.runId > b.runId : timeOrder > 0;
}

function failuresFor(run: CiRun): CiFailure[] {
  if (!run.conclusion || !failingConclusions.has(run.conclusion)) return [];
  const failedJobs = run.jobs.filter(
    (job) => job.conclusion !== null && failingConclusions.has(job.conclusion),
  );
  if (failedJobs.length === 0) return [{ workflowId: run.workflowId, name: "(workflow)" }];
  return failedJobs
    .filter((job) => !job.name.toLowerCase().includes("non-blocking"))
    .map((job) => ({ workflowId: run.workflowId, name: job.name }));
}

function failuresForAll(workflows: CiRun[]): CiFailure[] {
  return workflows.flatMap(failuresFor);
}

function failureKey(failure: CiFailure): string {
  return JSON.stringify([failure.workflowId, failure.name]);
}

/** Reconcile a complete or partial batch atomically, emitting at most one transition. */
export function reconcileCiState(
  state: CiState,
  runs: CiRun[],
  replaceSnapshot = false,
): CiReconciliation {
  const snapshotIds = new Set(runs.filter(eligible).map((run) => run.workflowId));
  const workflows = replaceSnapshot
    ? state.workflows.filter(
        (run) => run.workflowId === String(deployWorkflowId) || snapshotIds.has(run.workflowId),
      )
    : [...state.workflows];
  for (const run of runs) {
    if (!eligible(run)) continue;
    const index = workflows.findIndex((previous) => previous.workflowId === run.workflowId);
    if (index < 0) workflows.push(run);
    else if (newer(run, workflows[index])) workflows[index] = run;
  }
  const failures = failuresForAll(workflows);
  const status = failures.length ? "red" : workflows.length ? "green" : "unknown";
  const previous = new Set(failuresForAll(state.workflows).map(failureKey));
  const newFailures = failures.filter((failure) => !previous.has(failureKey(failure)));
  let transition: CiTransition | null = null;
  if (status === "red" && (state.status !== "red" || newFailures.length > 0)) {
    transition = { kind: "red", failures, newFailures };
  } else if (status === "green" && state.status === "red") {
    transition = { kind: "green", failures, newFailures: [] };
  }
  return { state: { status, workflows }, transition };
}

/** Whether the runs of one commit prove it green: every one has finished, none was cancelled or
 * failed in a blocking job, and at least one passed. */
export function provesGreen(runs: CiRun[]): boolean {
  const judged = (run: CiRun) =>
    eligible(run) || (run.status === "completed" && harmlessConclusions.has(run.conclusion ?? ""));
  return runs.every(judged) && reconcileCiState(emptyCiState(), runs).state.status === "green";
}

export function processCiRun(state: CiState, run: CiRun): CiReconciliation {
  return reconcileCiState(state, [run]);
}
