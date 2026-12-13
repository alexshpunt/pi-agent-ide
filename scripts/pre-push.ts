import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runChecks } from "./pre-push-checks.ts";
type BranchUpdate = { localOid: string; remoteRef: string; remoteOid: string };

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trimEnd();
}

function branchUpdates(input: string): BranchUpdate[] {
  return input
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [localRef, localOid, remoteRef, remoteOid, extra] = line.split(" ");
      if (
        !localRef ||
        !localOid ||
        !remoteRef ||
        !remoteOid ||
        extra !== undefined ||
        !/^[0-9a-f]{40,64}$/.test(localOid) ||
        !/^[0-9a-f]{40,64}$/.test(remoteOid)
      ) {
        throw new Error("Invalid pre-push ref data");
      }
      return { localOid, remoteRef, remoteOid };
    })
    .filter(
      ({ remoteRef, localOid }) => remoteRef.startsWith("refs/heads/") && !/^0+$/.test(localOid),
    );
}

function changedFiles(updates: BranchUpdate[]): string[] {
  const head = git("rev-parse", "HEAD");
  if (updates.some(({ localOid }) => localOid !== head)) {
    throw new Error(
      "Check out the branch being pushed before pushing it; the gate checks the checked-out commit.",
    );
  }
  if (git("status", "--porcelain", "--untracked-files=normal")) {
    throw new Error(
      "Commit, stash or remove worktree changes before pushing so checks run against the pushed commit.",
    );
  }

  let base: string;
  try {
    base = execFileSync("git", ["merge-base", "HEAD", "refs/remotes/origin/develop"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  } catch {
    throw new Error(
      "Cannot find a merge base with origin/develop; run `git fetch origin develop` and push again.",
    );
  }
  const bases = new Set([
    base,
    ...updates.map(({ remoteOid }) => remoteOid).filter((oid) => !/^0+$/.test(oid)),
  ]);
  const paths = new Set<string>();
  for (const from of bases) {
    const result = git("diff", "--name-only", "--no-renames", "-z", from, head, "--");
    for (const path of result.split("\0")) if (path) paths.add(path);
  }
  return [...paths];
}

export function filesForPush(input: string): string[] {
  const updates = branchUpdates(input);
  return updates.length ? changedFiles(updates) : [];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runChecks(filesForPush(readFileSync(0, "utf8")));
  } catch (error) {
    console.error(
      `Pre-push check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
