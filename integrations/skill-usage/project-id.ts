import { execFileSync } from "node:child_process";
import { win32 } from "node:path";

const projectName = /^[a-z0-9._-]+$/;

function repositoryName(path: string): string | undefined {
  const name = win32
    .basename(path.replace(/[:\\\\]/g, "/"))
    .replace(/\.git$/i, "")
    .toLowerCase();
  return projectName.test(name) ? name : undefined;
}

function git(cwd: string, ...args: string[]): string | undefined {
  try {
    return (
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

export function projectId(cwd: string): string | undefined {
  if (git(cwd, "rev-parse", "--is-inside-work-tree") !== "true") return undefined;
  const origin = git(cwd, "config", "--get", "remote.origin.url");
  if (origin) {
    // Use the URL path, not credentials, host, query, or fragment.
    let path = origin;
    if (origin.includes("://")) {
      try {
        path = new URL(origin).pathname;
      } catch {
        path = "";
      }
    }
    const name = repositoryName(path);
    if (name) return name;
  }
  const first = git(cwd, "worktree", "list", "--porcelain", "-z")?.split("\0", 1)[0];
  return first?.startsWith("worktree ")
    ? repositoryName(first.slice("worktree ".length))
    : undefined;
}
