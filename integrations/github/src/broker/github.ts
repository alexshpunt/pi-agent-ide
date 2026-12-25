import type { GithubClient } from "#github/client.ts";

/** GitHub reads used only on stream startup/reconnect and while enriching a transition. */
export type CiGithubClient = Pick<GithubClient, "graphql" | "rest" | "request">;
export interface CiRepository {
  owner: string;
  name: string;
}
export interface CiRun {
  id: number;
  run_attempt: number;
  workflow_id: number;
  name: string | null;
  head_sha: string;
  head_branch: string | null;
  event: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  html_url: string;
}
export interface CiBranchSnapshot {
  repository: CiRepository;
  branch: string;
  head: string;
}
export interface CiJob {
  id: number;
  name: string;
  conclusion: string | null;
  steps?: { name: string; conclusion: string | null; number: number }[];
}
export interface CiFailure {
  job: CiJob;
  errors: string[];
}
export interface CiPullRequest {
  number: number;
  title: string;
  html_url: string;
  head: { ref: string };
}
export interface CiCommit {
  sha: string;
  commit: { message: string };
  html_url: string;
}
export interface CiChange {
  commit: CiCommit;
  pullRequests: CiPullRequest[];
  taskIds: string[];
}

/** A job whose name says that its failure does not fail the commit. */
export const isNonBlocking = (jobName: string) => jobName.toLowerCase().includes("non-blocking");

export const repoPath = ({ owner, name }: CiRepository) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

/** Fetch all default branch heads in one operation. Runs require the REST Actions API:
 * GraphQL does not expose a repository workflow/run connection. */
export async function reconcileCi(
  client: CiGithubClient,
  repositories: CiRepository[],
  signal?: AbortSignal,
): Promise<CiBranchSnapshot[]> {
  if (!repositories.length) return [];
  const variables: Record<string, unknown> = {};
  const declarations: string[] = [];
  const fields: string[] = [];
  repositories.forEach((repo, i) => {
    variables[`owner${i}`] = repo.owner;
    variables[`name${i}`] = repo.name;
    declarations.push(`$owner${i}: String!`, `$name${i}: String!`);
    fields.push(
      `r${i}: repository(owner: $owner${i}, name: $name${i}) { defaultBranchRef { name target { oid } } }`,
    );
  });
  const data = await client.graphql<
    Record<string, { defaultBranchRef: { name: string; target: { oid: string } } | null } | null>
  >(`query CiBranches(${declarations.join(", ")}) { ${fields.join(" ")} }`, variables, signal);
  const snapshots: CiBranchSnapshot[] = [];
  for (const [i, repository] of repositories.entries()) {
    const ref = data[`r${i}`]?.defaultBranchRef;
    if (!ref?.name || !ref.target.oid)
      throw new Error(`CI default branch unavailable: ${repository.owner}/${repository.name}`);
    snapshots.push({ repository, branch: ref.name, head: ref.target.oid });
  }
  return snapshots;
}

const eligibleConclusions = new Set(["success", "failure", "timed_out", "startup_failure"]);
const maxWorkflowPages = 100;
// GitHub limits filtered workflow-run searches to 1,000 results.
const maxRunPages = 10;

/** Find the latest effective push run for each active workflow on the branch.
 * Incomplete pagination cannot establish a complete branch state. */
export async function listRuns(
  client: CiGithubClient,
  repository: CiRepository,
  branch: string,
  signal?: AbortSignal,
): Promise<{ runs: CiRun[]; truncated: boolean }> {
  const base = repoPath(repository);
  let route: string | undefined = `${base}/actions/workflows?per_page=100`;
  const seen = new Set<string>();
  const workflows = new Set<number>();
  let workflowCount = 0;
  while (route) {
    if (seen.has(route) || seen.size >= maxWorkflowPages) return { runs: [], truncated: true };
    seen.add(route);
    const page: {
      data: { total_count: number; workflows: { id: number; state: string }[] };
      next?: string;
    } = await client.rest("GET", route, undefined, signal);
    workflowCount += page.data.workflows.length;
    for (const workflow of page.data.workflows) {
      if (workflow.state === "active") workflows.add(workflow.id);
    }
    route = page.next;
    if (!route && workflowCount < page.data.total_count) return { runs: [], truncated: true };
  }

  const runs: CiRun[] = [];
  for (const workflow of workflows) {
    let next: string | undefined =
      `${base}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(branch)}&event=push&status=completed&per_page=100`;
    const pages = new Set<string>();
    let count = 0;
    while (next) {
      if (pages.has(next) || pages.size >= maxRunPages) return { runs, truncated: true };
      pages.add(next);
      const page: { data: { total_count: number; workflow_runs: CiRun[] }; next?: string } =
        await client.rest("GET", next, undefined, signal);
      count += page.data.workflow_runs.length;
      const eligible = page.data.workflow_runs.filter(
        (run) =>
          run.workflow_id === workflow &&
          run.event === "push" &&
          run.head_branch === branch &&
          run.status === "completed" &&
          eligibleConclusions.has(run.conclusion ?? ""),
      );
      if (eligible.length) {
        eligible.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
        runs.push(eligible[0]);
        break;
      }
      next = page.next;
      if (!next && (count < page.data.total_count || count >= maxRunPages * 100)) {
        return { runs, truncated: true };
      }
    }
  }
  return { runs, truncated: false };
}

/** Every push run of one commit on the branch, unfinished ones too. */
export async function listCommitRuns(
  client: CiGithubClient,
  repository: CiRepository,
  branch: string,
  sha: string,
  signal?: AbortSignal,
): Promise<{ runs: CiRun[]; truncated: boolean }> {
  const route = `${repoPath(repository)}/actions/runs?head_sha=${encodeURIComponent(sha)}&branch=${encodeURIComponent(branch)}&event=push&per_page=100`;
  const page: {
    data: { total_count: number; workflow_runs: CiRun[] };
    next?: string;
  } = await client.rest("GET", route, undefined, signal);
  const runs = page.data.workflow_runs.filter(
    (run) => run.head_sha === sha && run.head_branch === branch && run.event === "push",
  );
  // One commit does not have a hundred workflows: a second page leaves the commit unproven.
  return { runs, truncated: !!page.next };
}

/** Jobs are scoped to the specific attempt, so a rerun cannot show stale failures. */
export async function failedJobs(
  client: CiGithubClient,
  repository: CiRepository,
  runId: number,
  attempt: number,
  signal?: AbortSignal,
): Promise<CiFailure[]> {
  let route: string | undefined =
    `${repoPath(repository)}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
  const seen = new Set<string>();
  const failures: CiFailure[] = [];
  while (route) {
    if (seen.has(route)) throw new Error("CI job pagination cycle");
    seen.add(route);
    const page: { data: { jobs: CiJob[] }; next?: string } = await client.rest(
      "GET",
      route,
      undefined,
      signal,
    );
    for (const job of page.data.jobs) {
      if (new Set(["failure", "timed_out", "startup_failure"]).has(job.conclusion ?? ""))
        failures.push({ job, errors: [] });
    }
    route = page.next;
  }
  return failures;
}

/** The error lines of each blocking failed job. A log that cannot be read, such as an expired one,
 * leaves a line that says so: a notice must not wait for it. */
export async function failureLogs(
  client: CiGithubClient,
  repository: CiRepository,
  details: CiFailure[],
  signal?: AbortSignal,
): Promise<CiFailure[]> {
  const result: CiFailure[] = [];
  for (const { job } of details) {
    if (isNonBlocking(job.name)) continue;
    let errors: string[];
    try {
      const log = await client.request(
        "GET",
        `${repoPath(repository)}/actions/jobs/${job.id}/logs`,
        undefined,
        signal,
      );
      errors = new TextDecoder()
        .decode(log.bytes)
        .split(/\r?\n/)
        .filter((line) => /(?:##\[error\]|\berror\b|\bfail(?:ed|ure)\b)/i.test(line))
        .slice(-30);
    } catch (error) {
      if (signal?.aborted) throw error;
      console.warn(
        `CI job log unreadable: ${repository.owner}/${repository.name} job ${job.id}`,
        error,
      );
      errors = ["The job log could not be read"];
    }
    result.push({ job, errors });
  }
  return result;
}

/** Compare all commits and associate each with merged PRs; unassociated commits stay visible. */
export async function compareCi(
  client: CiGithubClient,
  repository: CiRepository,
  base: string,
  head: string,
  signal?: AbortSignal,
): Promise<CiChange[]> {
  let route: string | undefined =
    `${repoPath(repository)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=100`;
  const pages = new Set<string>();
  const commits: CiCommit[] = [];
  let total = 0;
  while (route) {
    if (pages.has(route)) throw new Error("CI comparison pagination cycle");
    pages.add(route);
    const page: { data: { total_commits: number; commits: CiCommit[] }; next?: string } =
      await client.rest("GET", route, undefined, signal);
    total = page.data.total_commits;
    commits.push(...page.data.commits);
    route = page.next;
  }
  if (commits.length < total) throw new Error("CI comparison is incomplete");
  const changes: CiChange[] = [];
  for (const commit of commits) {
    let next: string | undefined =
      `${repoPath(repository)}/commits/${encodeURIComponent(commit.sha)}/pulls?per_page=100`;
    const prs: CiPullRequest[] = [];
    const seen = new Set<string>();
    while (next) {
      if (seen.has(next)) throw new Error("CI pull request pagination cycle");
      seen.add(next);
      const page: {
        data: (CiPullRequest & { merged_at?: string | null; base?: { ref: string } })[];
        next?: string;
      } = await client.rest("GET", next, undefined, signal);
      prs.push(...page.data.filter((pr) => !!pr.merged_at));
      next = page.next;
    }
    const taskIds = [
      ...new Set(
        prs
          .flatMap((pr) => `${pr.title} ${pr.head.ref}`.match(/\b[A-Z][A-Z0-9]+-\d+\b/gi) ?? [])
          .map((id) => id.toUpperCase()),
      ),
    ];
    changes.push({ commit, pullRequests: prs, taskIds });
  }
  return changes;
}

/**
 * The change lines of a message in commit order, one per merged PR, at the place of its first commit.
 * `pullRequestPrefix` starts a PR line, before its task IDs and title. A commit without a PR has a
 * line only when `commitLine` is given.
 */
export function changeLines(
  changes: CiChange[],
  pullRequestPrefix: (pullRequest: CiPullRequest) => string,
  commitLine?: (commit: CiCommit) => string,
): string[] {
  const listed: (CiCommit | CiPullRequest)[] = [];
  // A commit can be in several merged PRs and then has the IDs of all of them, so the commits of one
  // PR can differ: its line collects the IDs of all its commits.
  const idsByPullRequest = new Map<number, Set<string>>();
  for (const { commit, pullRequests, taskIds } of changes) {
    if (!pullRequests.length) listed.push(commit);
    for (const pr of pullRequests) {
      const ids = idsByPullRequest.get(pr.number) ?? new Set<string>();
      if (!idsByPullRequest.has(pr.number)) listed.push(pr);
      idsByPullRequest.set(pr.number, ids);
      for (const id of taskIds) ids.add(id);
    }
  }

  return listed.flatMap((item) => {
    if ("sha" in item) return commitLine ? [commitLine(item)] : [];
    const unnamed = [...(idsByPullRequest.get(item.number) ?? [])].filter(
      (id) => !new RegExp(`\\b${id}\\b`, "i").test(item.title),
    );
    return [[pullRequestPrefix(item), unnamed.join(", "), item.title].filter(Boolean).join(" ")];
  });
}
