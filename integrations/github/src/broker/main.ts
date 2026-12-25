import { constants } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { GithubAppAuth } from "#github/auth.ts";
import { GithubClient } from "#github/client.ts";
import { loadGithubConfig } from "#github/config.ts";
import { runBroker } from "./broker.ts";
import { runDeployClient } from "./deploy.ts";

async function workerConfig(
  filePath: string,
): Promise<{ receiverUrl: string; consumerToken: string }> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 1024 * 1024
    )
      throw new Error("Unsafe receiver configuration file");
    const data: unknown = JSON.parse(await file.readFile("utf8"));
    if (
      !data ||
      typeof data !== "object" ||
      !("receiverUrl" in data) ||
      !("consumerToken" in data) ||
      typeof data.receiverUrl !== "string" ||
      typeof data.consumerToken !== "string" ||
      !data.consumerToken
    )
      throw new Error("Invalid receiver configuration");
    const url = new URL(data.receiverUrl);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      throw new Error("Invalid receiver URL");
    return { receiverUrl: url.origin, consumerToken: data.consumerToken };
  } finally {
    await file.close();
  }
}

async function main(): Promise<void> {
  const home = homedir();
  const stateDir = path.join(home, ".local/state/pi-agent-github");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const directory = await lstat(stateDir);
  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    (directory.mode & 0o077) !== 0
  )
    throw new Error("Unsafe broker state directory");
  const release = await lockfile.lock(stateDir, { stale: 10_000, retries: 0 });
  const socketPath = process.env.PI_GITHUB_BROKER_SOCKET || path.join(stateDir, "broker.sock");
  try {
    try {
      const existing = await lstat(socketPath);
      if (!existing.isSocket() || existing.uid !== process.getuid())
        throw new Error("Unsafe existing broker socket");
      await unlink(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const config = await workerConfig(
      process.env.PI_GITHUB_BROKER_RECEIVER_CONFIG ||
        path.join(home, ".config/agent-infrastructure/worker.json"),
    );
    const workspace = process.env.PI_GITHUB_BROKER_WORKSPACE?.trim();
    if (!workspace) throw new Error("PI_GITHUB_BROKER_WORKSPACE is required");
    const credentials = new GithubAppAuth(await loadGithubConfig(process.cwd()));
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const client = new GithubClient(credentials);
      await Promise.all([
        runBroker({
          client,
          workspace,
          roots: [
            path.join(home, "dev"),
            path.join(home, "dev/pi"),
            path.join(home, "dev/herdr"),
            path.join(home, "dev/benchmarks"),
            path.join(home, ".pi"),
          ],
          stateFile: path.join(stateDir, "state.json"),
          socketPath,
          url: config.receiverUrl,
          token: config.consumerToken,
          signal: controller.signal,
        }),
        runDeployClient({
          socketPath,
          executable: path.join(home, "dev/herdr/herdr-app-plugins/tools/instance/instance"),
          client,
          signal: controller.signal,
        }),
      ]);
    } finally {
      controller.abort();
      credentials.clear();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  } finally {
    await release();
  }
}

main().catch((error: unknown) => {
  console.error("GitHub broker stopped:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
});
