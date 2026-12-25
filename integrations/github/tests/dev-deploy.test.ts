import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { deployEvent } from "#github/broker/deploy.ts";
import type { CiGithubClient } from "#github/broker/github.ts";
import type { GithubEvent } from "#github/broker/transport.ts";

const event: GithubEvent = {
  seq: 42,
  delivery: "fixture",
  event: "push",
  receivedAt: "2026-01-01",
  repository: "acme/repo",
  defaultBranch: "develop",
  payload: { before: "old", after: "new" },
};
const client = {
  rest: async (_method: string, route: string) => {
    if (route.includes("/compare/"))
      return {
        data: {
          total_commits: 2,
          commits: ["first", "new"].map((sha) => ({
            sha,
            commit: { message: "fixture" },
            html_url: "https://example.test/commit",
          })),
        },
      };
    if (route.includes("/pulls?"))
      return {
        data: [
          {
            number: 12,
            title: "LPT-42 fixture",
            html_url: "https://example.test/pr",
            head: { ref: "lpt-42" },
            merged_at: "2026-01-01",
          },
        ],
      };
    throw new Error(`Unexpected route: ${route}`);
  },
} as CiGithubClient;

async function stub(dir: string, status: string): Promise<{ executable: string; calls: string }> {
  const executable = join(dir, "instance");
  const calls = join(dir, "calls");
  const entries = [
    { part: "matched", repository: "acme/repo", checkout: "/checkout", branch: "develop" },
    { part: "other-repo", repository: "acme/other", checkout: "/other", branch: "develop" },
    { part: "other-branch", repository: "acme/repo", checkout: "/branch", branch: "main" },
  ];
  const result = {
    part: "matched",
    status,
    from: "old",
    sha: "new",
    reason: "fixture-reason",
    step: "fixture-step",
    output: "fixture-output",
  };
  await writeFile(
    executable,
    `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');\nconsole.log(JSON.stringify(args.includes('--list') ? ${JSON.stringify(entries)} : ${JSON.stringify([result])}));\nif (!args.includes('--list') && ${JSON.stringify(["skipped", "failed"].includes(status))}) process.exitCode = 1;\n`,
  );
  await chmod(executable, 0o700);
  return { executable, calls };
}

for (const status of ["installed", "already-installed", "held"]) {
  it(`does not notify for ${status}, and deploys only the matching repository and branch`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "broker-dev-deploy-"));
    try {
      const { executable, calls } = await stub(dir, status);
      expect(
        await deployEvent(event, executable, client, new AbortController().signal),
      ).toBeUndefined();
      const commands = (await readFile(calls, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
      expect(commands).toEqual([
        ["dev", "deploy", "--list", "--json"],
        ["dev", "deploy", "matched", "--json"],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const status of ["skipped", "failed"]) {
  it(`reports ${status} with the failing part, commit, task, PR and diagnostics`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "broker-dev-deploy-"));
    try {
      const { executable, calls } = await stub(dir, status);
      const message = await deployEvent(event, executable, client, new AbortController().signal);
      expect(message?.status).toBe(status);
      // One listing and one deploy: a reason other than the install lock is not retried.
      expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(2);
      expect(message?.message).toContain("matched");
      for (const value of [
        "new",
        "LPT-42",
        "https://example.test/pr",
        "fixture-step",
        "fixture-reason",
        "fixture-output",
      ])
        expect(message?.message).toEqual(expect.stringContaining(value));
      // Both commits are in one PR whose title names its task.
      const prLines = message?.message
        .split("\n")
        .filter((line) => line.includes("https://example.test/pr"));
      expect(prLines).toHaveLength(1);
      expect(prLines?.[0].match(/LPT-42/gi)).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
it("reports a mixed skipped and failed deploy as failed while retaining both parts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "broker-dev-deploy-"));
  const executable = join(dir, "instance");
  try {
    await writeFile(
      executable,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const parts = ['skipped-part', 'failed-part'];
console.log(JSON.stringify(args.includes('--list') ? parts.map(part => ({part, repository:'acme/repo', checkout:'/fixture', branch:'develop'})) : [{part:args[2], status:args[2] === 'skipped-part' ? 'skipped' : 'failed', reason:'reason-' + args[2]}]));
if (!args.includes('--list')) process.exitCode = 1;
`,
    );
    await chmod(executable, 0o700);
    const result = await deployEvent(event, executable, client, new AbortController().signal);
    expect(result?.status).toBe("failed");
    expect(result?.message).toContain("reason-skipped-part");
    expect(result?.message).toContain("reason-failed-part");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("retains every failing part and its output tail when diagnostics are large", async () => {
  const dir = await mkdtemp(join(tmpdir(), "broker-dev-deploy-"));
  const executable = join(dir, "instance");
  try {
    await writeFile(
      executable,
      `#!/usr/bin/env node\nconst args = process.argv.slice(2);\nconst parts = ['part-a', 'part-b', 'part-c', 'part-d'];\nconsole.log(JSON.stringify(args.includes('--list') ? parts.map(part => ({part, repository:'acme/repo', checkout:'/fixture', branch:'develop'})) : [{part:args[2], status:'failed', sha:'commit-' + args[2], step:'step-' + args[2], reason:'reason-' + args[2], output:'x'.repeat(40000) + 'tail-' + args[2]}]));\nif (!args.includes('--list')) process.exitCode = 1;\n`,
    );
    await chmod(executable, 0o700);
    const message = await deployEvent(event, executable, client, new AbortController().signal);
    expect(message).toBeDefined();
    expect(message?.message.length).toBeLessThanOrEqual(100_000);
    for (const part of ["part-a", "part-b", "part-c", "part-d"]) {
      for (const value of [
        part,
        `commit-${part}`,
        `step-${part}`,
        `reason-${part}`,
        `tail-${part}`,
      ])
        expect(message?.message).toContain(value);
    }
    expect(message?.message).toMatch(/truncat/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("retries a transient install lock once before reporting failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "broker-dev-deploy-"));
  const executable = join(dir, "instance");
  const calls = join(dir, "calls");
  try {
    await writeFile(
      executable,
      `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nif (args.includes('--list')) { console.log(JSON.stringify([{part:'matched',repository:'acme/repo',checkout:'/fixture',branch:'develop'}])); } else {\n  fs.appendFileSync(${JSON.stringify(calls)}, 'call\\n');\n  const count = fs.readFileSync(${JSON.stringify(calls)}, 'utf8').trim().split('\\n').length;\n  console.log(JSON.stringify([{part:'matched',status: count === 1 ? 'failed' : 'already-installed', from:'old', sha:'new', ...(count === 1 ? {reason:'Example install is locked at /fixture'} : {})}]));\n  if (count === 1) process.exitCode = 1;\n}\n`,
    );
    await chmod(executable, 0o700);
    expect(
      await deployEvent(event, executable, client, new AbortController().signal),
    ).toBeUndefined();
    expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 75_000);
