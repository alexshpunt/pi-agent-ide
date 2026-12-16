import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const API = "https://api.github.com/repos/alexshpunt/pi-agent-ide";
const ATTEMPTS = 61;
const INTERVAL_MS = 10_000;

type PublishOptions = {
  fetcher?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
  attempts?: number;
};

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
    if (response.status !== 404) throw new Error(`Commit lookup failed: HTTP ${response.status}`);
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

async function main(): Promise<void> {
  const revision = process.argv[2] ?? "";
  const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const { GithubAppAuth } = (await import(
    pathToFileURL(path.join(root, "integrations/github/src/auth.ts")).href
  )) as {
    GithubAppAuth: new (config: {
      appId: number;
      installationId: number;
      privateKeyPath: string;
    }) => { getToken(): Promise<{ token: string }>; clear(): void };
  };
  const { loadGithubConfig } = (await import(
    pathToFileURL(path.join(root, "integrations/github/src/config.ts")).href
  )) as {
    loadGithubConfig(
      cwd: string,
    ): Promise<{ appId: number; installationId: number; privateKeyPath: string }>;
  };
  const auth = new GithubAppAuth(await loadGithubConfig(process.cwd()));
  try {
    const { token } = await auth.getToken();
    await publishGateStatus(revision, token);
    console.error(`pre-push: recorded pre-push-gate for ${revision}`);
  } finally {
    auth.clear();
  }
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
