import { execFileSync, spawn, spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CHECK_THREADS, runChecks } from "./pre-push-checks.ts";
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

export function checkPush(
  input: string,
  host = hostname(),
  ci = Boolean(process.env.CI),
  wait: (ms: number) => void = (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
): string | undefined {
  const updates = branchUpdates(input);
  const first = updates[0];
  if (!first) return;
  const paths = changedFiles(updates);
  const revision = first.localOid;
  if (git("rev-parse", "HEAD") !== revision) throw new Error("The checked-out revision changed");
  console.error(`pre-push: checking revision ${revision}`);
  if (paths.length === 0) return revision;

  if (ci || !host.toLowerCase().includes("laptop")) {
    runChecks(paths);
  } else {
    const runner = path.join(homedir(), "dev/native-runner/scripts/route-check.mjs");
    // The list travels as one argument, and a system limits its size.
    const encodedPaths = deflateSync(JSON.stringify(paths)).toString("base64url");
    const runRemote = () => {
      if (!existsSync(runner)) return "unavailable";
      const result = spawnSync(
        process.execPath,
        [
          runner,
          "--owner",
          "pi-agent-ide-pre-push",
          "--source",
          process.cwd(),
          "--revision",
          revision,
          "--",
          "bash",
          "-c",
          'export PATH="$HOME/.local/bin:$PATH"; pnpm install --frozen-lockfile --config.optimistic-repeat-install=false && exec node --experimental-strip-types scripts/pre-push-run-checks.ts "$1"',
          "pre-push",
          encodedPaths,
        ],
        {
          stdio: ["inherit", "pipe", "inherit"],
          encoding: "utf8",
          maxBuffer: 8 * 1024 * 1024,
          env: {
            ...process.env,
            PI_WORKER_MEM: "4G",
            PI_WORKER_WINDOWS_MEM: "1G",
            PI_WORKER_DISK: "4G",
            PI_WORKER_THREADS: String(CHECK_THREADS),
          },
        },
      );
      if (result.stdout) process.stdout.write(result.stdout);
      if (!result.error && result.status === 0) return "passed";
      // route-check emits these only when the remote command never started.
      if (
        result.status === 70 &&
        /(?:^|\n)(?:\S+: cancelled job receipt recorded;[^\n]*\n\S+ waiting-for-[^\n]*|\S+ unreachable)\ncheck exit code: 70\s*$/.test(
          result.stdout,
        )
      )
        return "unavailable";
      throw new Error("Required remote pre-push check failed or is unavailable", {
        cause: result.error,
      });
    };
    console.error(
      "pre-push: running checks on the remote worker (approved route). Do not interrupt or bypass this hook; wait for it to finish.",
    );
    let remote = runRemote();
    if (remote === "unavailable") {
      console.error(
        "pre-push: worker unavailable; waiting 30 seconds before retrying (approved route). Do not interrupt or bypass this hook; wait for it to finish.",
      );
      wait(30_000);
      remote = runRemote();
    }
    if (remote === "unavailable") {
      console.error(
        "pre-push: worker still unavailable; checking laptop capacity for the approved fallback. Do not interrupt or bypass this hook; wait for it to finish.",
      );
      const capacity = spawnSync(
        process.execPath,
        [path.join(path.dirname(runner), "capacity.mjs"), "--json"],
        {
          encoding: "utf8",
          timeout: 20_000,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      let laptopOk = false;
      if (!capacity.error && capacity.status === 0) {
        try {
          const snapshot = JSON.parse(capacity.stdout) as { laptop?: { state?: unknown } } | null;
          laptopOk = snapshot?.laptop?.state === "ok";
        } catch {
          // An invalid capacity result cannot authorize local work.
        }
      }
      if (!laptopOk) throw new Error("Worker unavailable and laptop capacity is not confirmed");
      if (
        git("rev-parse", "HEAD") !== revision ||
        git("status", "--porcelain", "--untracked-files=normal")
      ) {
        throw new Error("The checked-out revision or worktree changed while checks were running");
      }
      console.error(
        "pre-push: worker unavailable; running the same checks on this laptop (approved fallback, LPT-2851). Do not interrupt or bypass this hook; wait for it to finish.",
      );
      runChecks(paths);
    }
  }
  if (
    git("rev-parse", "HEAD") !== revision ||
    git("status", "--porcelain", "--untracked-files=normal")
  ) {
    throw new Error("The checked-out revision or worktree changed while checks were running");
  }
  return revision;
}
function publish(revision: string, detached: boolean): void {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "pre-push-status.ts");
  const args = ["--experimental-transform-types", script, revision];
  if (!detached) {
    const result = spawnSync(process.execPath, args, { stdio: "inherit" });
    if (result.error || result.status !== 0)
      throw new Error("Could not record the pre-push gate", { cause: result.error });
    return;
  }
  const log = path.resolve(git("rev-parse", "--git-path", "pre-push-gate.log"));
  const fd = openSync(log, "a", 0o600);
  try {
    const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", fd, fd] });
    child.unref();
  } finally {
    closeSync(fd);
  }
  console.error(
    `pre-push: recording ${revision} after push; see ${log} if the status is missing. Rerun with --record to recover.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === "--record") {
      const head = git("rev-parse", "HEAD");
      const revision = checkPush(
        `refs/heads/record ${head} refs/heads/record ${"0".repeat(head.length)}\n`,
      );
      if (!revision) throw new Error("No revision was checked");
      publish(revision, false);
    } else {
      const revision = checkPush(readFileSync(0, "utf8"));
      if (revision) publish(revision, true);
    }
  } catch (error) {
    console.error(
      `Pre-push check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
