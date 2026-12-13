import { describe, expect, it, vi } from "vitest";
import {
  compareCi,
  failedJobs,
  failureLogs,
  listRuns,
  reconcileCi,
  type CiGithubClient,
  type CiRun,
} from "#github/broker/github.ts";

const repo = { owner: "org", name: "repo" };
const run = (id: number, workflow: number, conclusion: string): CiRun => ({
  id,
  workflow_id: workflow,
  run_attempt: 1,
  name: "CI",
  head_sha: "sha",
  head_branch: "develop",
  event: "push",
  status: "completed",
  conclusion,
  created_at: `2026-01-${String(id).padStart(2, "0")}`,
  updated_at: "",
  html_url: "",
});
const client = (overrides: Partial<CiGithubClient>): CiGithubClient => ({
  graphql: vi.fn(),
  rest: vi.fn(),
  request: vi.fn(),
  ...overrides,
});

describe("CI GitHub reads", () => {
  it("fetches all heads in one GraphQL request and no REST requests", async () => {
    const graphql = vi.fn().mockResolvedValue({
      r0: { defaultBranchRef: { name: "develop", target: { oid: "abc" } } },
      r1: { defaultBranchRef: { name: "main", target: { oid: "def" } } },
    });
    const c = client({ graphql });
    expect(await reconcileCi(c, [repo, { owner: "org", name: "other" }])).toEqual([
      { repository: repo, branch: "develop", head: "abc" },
      { repository: { owner: "org", name: "other" }, branch: "main", head: "def" },
    ]);
    expect(graphql).toHaveBeenCalledOnce();
    expect(c.rest).not.toHaveBeenCalled();
  });
  it("finds the latest eligible push run for every active workflow across pages", async () => {
    const rest = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          total_count: 3,
          workflows: [
            { id: 1, state: "active" },
            { id: 9, state: "disabled_manually" },
          ],
        },
        next: "workflows-page-2",
      })
      .mockResolvedValueOnce({ data: { total_count: 3, workflows: [{ id: 2, state: "active" }] } })
      .mockResolvedValueOnce({
        data: { total_count: 2, workflow_runs: [run(2, 1, "cancelled")] },
        next: "runs-page-2",
      })
      .mockResolvedValueOnce({ data: { total_count: 2, workflow_runs: [run(1, 1, "failure")] } })
      .mockResolvedValueOnce({
        data: { total_count: 2, workflow_runs: [run(4, 2, "neutral"), run(3, 2, "success")] },
      });
    expect(await listRuns(client({ rest }), repo, "develop")).toEqual({
      runs: [run(1, 1, "failure"), run(3, 2, "success")],
      truncated: false,
    });
    expect(rest).toHaveBeenCalledTimes(5);
    expect(rest.mock.calls[2]?.[1]).toContain(
      "/workflows/1/runs?branch=develop&event=push&status=completed",
    );
    expect(rest.mock.calls[4]?.[1]).toContain("/workflows/2/runs?");
  });
  it("signals incomplete workflow enumeration and pagination cycles", async () => {
    const missingPage = vi.fn().mockResolvedValue({
      data: { total_count: 2, workflows: [{ id: 1, state: "active" }] },
    });
    expect(await listRuns(client({ rest: missingPage }), repo, "develop")).toEqual({
      runs: [],
      truncated: true,
    });
    const cycle = vi
      .fn()
      .mockResolvedValueOnce({ data: { total_count: 1, workflows: [{ id: 1, state: "active" }] } })
      .mockResolvedValue({
        data: { total_count: 1001, workflow_runs: [run(2, 1, "skipped")] },
        next: "same-page",
      });
    expect(await listRuns(client({ rest: cycle }), repo, "develop")).toEqual({
      runs: [],
      truncated: true,
    });
  });
  it("marks an exhausted filtered search incomplete instead of losing older state", async () => {
    const rest = vi
      .fn()
      .mockResolvedValueOnce({ data: { total_count: 1, workflows: [{ id: 1, state: "active" }] } });
    for (let page = 1; page <= 10; page++) {
      rest.mockResolvedValueOnce({
        data: {
          total_count: 1001,
          workflow_runs: Array.from({ length: 100 }, () => run(2, 1, "cancelled")),
        },
        ...(page < 10 ? { next: `page-${page + 1}` } : {}),
      });
    }
    expect(await listRuns(client({ rest }), repo, "develop")).toEqual({
      runs: [],
      truncated: true,
    });
    expect(rest).toHaveBeenCalledTimes(11);
  });
  it("returns a complete empty state when an active workflow has no eligible runs", async () => {
    const rest = vi
      .fn()
      .mockResolvedValueOnce({ data: { total_count: 1, workflows: [{ id: 1, state: "active" }] } })
      .mockResolvedValueOnce({ data: { total_count: 1, workflow_runs: [run(1, 1, "skipped")] } });
    expect(await listRuns(client({ rest }), repo, "develop")).toEqual({
      runs: [],
      truncated: false,
    });
  });
  it("gets failures for the requested attempt, ignoring non-blocking jobs", async () => {
    const rest = vi.fn().mockResolvedValue({
      data: {
        jobs: [
          {
            id: 1,
            name: "build",
            conclusion: "failure",
            steps: [{ name: "test", conclusion: "failure", number: 2 }],
          },
          { id: 2, name: "non-blocking test", conclusion: "failure" },
        ],
      },
    });
    const request = vi
      .fn()
      .mockResolvedValue({ bytes: new TextEncoder().encode("ok\n##[error]broken\n") });
    const result = await failedJobs(client({ rest, request }), repo, 7, 2);
    expect(result).toHaveLength(2);
    expect(request).not.toHaveBeenCalled();
    const enriched = await failureLogs(client({ request }), repo, result);
    expect(enriched[0]?.errors).toEqual(["##[error]broken"]);
    expect(rest.mock.calls[0]?.[1]).toContain("/runs/7/attempts/2/jobs");
    expect(request).toHaveBeenCalledOnce();
  });
  it("keeps bare commits and extracts task IDs from merged PRs", async () => {
    const rest = vi
      .fn()
      .mockResolvedValueOnce({
        data: {
          total_commits: 2,
          commits: [
            { sha: "a", commit: { message: "first" }, html_url: "" },
            { sha: "b", commit: { message: "second" }, html_url: "" },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: [
          {
            number: 1,
            title: "LPT-42: fix",
            html_url: "",
            head: { ref: "lpt-42-fix" },
            merged_at: "2026-01-01",
          },
        ],
      })
      .mockResolvedValueOnce({ data: [] });
    const changes = await compareCi(client({ rest }), repo, "base", "head");
    expect(changes[0]?.taskIds).toEqual(["LPT-42"]);
    expect(changes[1]?.pullRequests).toEqual([]);
  });
  it("rejects an incomplete comparison", async () => {
    const rest = vi.fn().mockResolvedValue({ data: { total_commits: 2, commits: [] } });
    await expect(compareCi(client({ rest }), repo, "base", "head")).rejects.toThrow(
      "CI comparison is incomplete",
    );
  });
});
