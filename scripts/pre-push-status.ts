import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REPOSITORY = "https://github.com/alexshpunt/pi-agent-ide.git";
const API = "https://api.github.com/repos/alexshpunt/pi-agent-ide";
const ATTEMPTS = 61;
const INTERVAL_MS = 10_000;
const UNKNOWN_COMMIT_MESSAGE = "No commit found for SHA";

type PublishOptions = {
  fetcher?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  attempts?: number;
};

/** GitHub's `message` from an error answer, if its body has a readable one. */
async function errorMessage(response: Response): Promise<string | undefined> {
  const body = (await response.json().catch(() => undefined)) as { message?: unknown } | undefined;
  return typeof body?.message === "string" ? body.message : undefined;
}

/**
 * Return for a lookup answer that means the pushed commit has not reached GitHub yet:
 * 404, or a 422 that says so. Throw for any other failure.
 */
async function assertCommitPending(response: Response): Promise<void> {
  if (response.status === 404) return;

  // 422 also covers permanent errors, so only the message tells them apart.
  const message = response.status === 422 ? await errorMessage(response) : undefined;
  if (message?.includes(UNKNOWN_COMMIT_MESSAGE)) return;

  throw new Error(`Commit lookup failed: HTTP ${response.status}${message ? `: ${message}` : ""}`);
}

/** Wait for GitHub to receive a checked revision, then record its successful gate. */
export async function publishGateStatus(
  revision: string,
  token: string,
  options: PublishOptions = {},
): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(revision)) throw new Error("Invalid checked revision");
  const fetcher = options.fetcher ?? fetch;
  const wait =
    options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const attempts = options.attempts ?? ATTEMPTS;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  let found = false;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const response = await fetcher(`${API}/commits/${revision}`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      found = true;
      break;
    }
    await assertCommitPending(response);
    if (attempt + 1 < attempts) await wait(INTERVAL_MS);
  }
  if (!found) throw new Error("The checked revision did not appear on GitHub");
  const response = await fetcher(`${API}/statuses/${revision}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      state: "success",
      context: "pre-push-gate",
      description: "Pre-push checks passed",
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Status publication failed: HTTP ${response.status}`);
}

/** The token that Git uses to push to this repository. */
function pushToken(): string {
  const answer = execFileSync("git", ["credential", "fill"], {
    input: `url=${REPOSITORY}\n\n`,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const token = /^password=(.+)$/m.exec(answer)?.[1];
  if (!token) throw new Error(`Git has no credentials for ${REPOSITORY}`);
  return token;
}

async function main(): Promise<void> {
  const revision = process.argv[2] ?? "";
  await publishGateStatus(revision, pushToken());
  console.error(`pre-push: recorded pre-push-gate for ${revision}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(
      `pre-push: status publication failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    console.error(
      "Run `node --experimental-strip-types scripts/pre-push.ts --record` from the checked-out, clean revision to rerun the gate and record it.",
    );
    process.exitCode = 1;
  });
}
