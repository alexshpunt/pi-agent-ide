import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const MAX_BUFFER = 16 * 1024 * 1024;
const LOCK_RETRIES = 20;
const LOCK_RETRY_MS = 150;

/** Run Git in `repository`. Retries while another process holds the index lock. */
export async function git(repository: string, args: readonly string[]): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await run("git", ["-C", repository, ...args], {
        maxBuffer: MAX_BUFFER,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      return stdout;
    } catch (error) {
      // Another Pi session or the user's Git may hold the index lock for a moment.
      if (attempt < LOCK_RETRIES && /index\.lock/u.test(failureText(error))) {
        await sleep(LOCK_RETRY_MS);
        continue;
      }
      throw error;
    }
  }
}

function failureText(error: unknown): string {
  if (!(error instanceof Error)) return "";
  const { stderr } = error as { stderr?: unknown };
  return typeof stderr === "string" ? stderr : error.message;
}

/**
 * The work tree that holds `directory`, or undefined when it is outside Git, Git is missing,
 * or the repository ignores the directory (it could never be committed).
 */
export async function detectRepository(directory: string): Promise<string | undefined> {
  let repository: string;
  try {
    repository = (await git(directory, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return undefined;
  }
  if (!repository) return undefined;
  try {
    // Exit code 0 means the path is ignored.
    await git(directory, ["check-ignore", "-q", "--", "."]);
    return undefined;
  } catch {
    return repository;
  }
}
