import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { compareCi, type CiGithubClient } from "./github.ts";
import { parseEvent, type GithubEvent } from "./transport.ts";

const exec = promisify(execFile);
type InventoryEntry = { part: string; repository: string; checkout: string; branch: string };
type DeployResult = {
  part: string;
  status: "installed" | "already-installed" | "held" | "skipped" | "failed";
  from?: string | null;
  sha?: string | null;
  reason?: string;
  step?: string;
  output?: string;
};

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

async function command(
  executable: string,
  args: string[],
  signal: AbortSignal,
): Promise<{ stdout: string; failed: boolean }> {
  try {
    const { stdout } = await exec(executable, ["dev", "deploy", ...args, "--json"], {
      signal,
      maxBuffer: 1024 * 1024,
    });
    return { stdout, failed: false };
  } catch (error) {
    // Failed and skipped results can be delivered in JSON with a nonzero exit code.
    if (
      !signal.aborted &&
      record(error) &&
      typeof error.code === "number" &&
      typeof error.stdout === "string" &&
      error.stdout.trim()
    )
      return { stdout: error.stdout, failed: true };
    throw error;
  }
}

function inventory(value: unknown): InventoryEntry[] {
  if (
    !Array.isArray(value) ||
    !value.every(
      (item) =>
        record(item) &&
        typeof item.part === "string" &&
        typeof item.repository === "string" &&
        typeof item.checkout === "string" &&
        typeof item.branch === "string",
    )
  )
    throw new Error("Invalid dev deploy inventory");
  return value as InventoryEntry[];
}

async function loadInventory(executable: string, signal: AbortSignal): Promise<InventoryEntry[]> {
  let stdout = "";
  let stderr = "";
  let code: number | string = 0;
  try {
    const output = await exec(executable, ["dev", "deploy", "--list", "--json"], {
      signal,
      maxBuffer: 1024 * 1024,
    });
    stdout = output.stdout;
    stderr = output.stderr;
    return inventory(JSON.parse(stdout) as unknown);
  } catch (error) {
    if (signal.aborted) throw error;
    if (record(error)) {
      if (typeof error.stdout === "string") stdout = error.stdout;
      if (typeof error.stderr === "string") stderr = error.stderr;
      if (typeof error.code === "number" || typeof error.code === "string") code = error.code;
    }
    throw new Error(
      `Inventory read failed (exit code: ${code}): ${(error instanceof Error ? error.message : String(error)).slice(0, 2048)}\nstdout (first 2048 characters): ${stdout.slice(0, 2048)}\nstderr (first 2048 characters): ${stderr.slice(0, 2048)}`,
      { cause: error },
    );
  }
}

function result(value: unknown, part: string): DeployResult {
  if (!Array.isArray(value) || value.length !== 1)
    throw new Error(`Invalid dev deploy result for ${part}`);
  value = value[0];
  if (
    !record(value) ||
    value.part !== part ||
    typeof value.status !== "string" ||
    !["installed", "already-installed", "held", "skipped", "failed"].includes(value.status) ||
    [value.from, value.sha].some(
      (item) => item !== undefined && item !== null && typeof item !== "string",
    ) ||
    [value.reason, value.step, value.output].some(
      (item) => item !== undefined && typeof item !== "string",
    )
  )
    throw new Error(`Invalid dev deploy result for ${part}`);
  return value as DeployResult;
}

/** Execute the deploys for a default-branch event and report failures or skips. */
export async function deployEvent(
  event: GithubEvent,
  executable: string,
  client: CiGithubClient,
  signal: AbortSignal,
  lookup: (repository: string) => Promise<InventoryEntry[]> = () =>
    loadInventory(executable, signal),
  refreshInventory?: () => Promise<InventoryEntry[]>,
  onInventoryError: (message: string) => void = () => {},
): Promise<{ status: "failed" | "skipped"; message: string } | undefined> {
  const payload = record(event.payload) ? event.payload : {};
  const after = typeof payload.after === "string" ? payload.after : "unknown";
  const before = typeof payload.before === "string" ? payload.before : undefined;
  const failures: string[] = [];
  const outcome: { status: "failed" | "skipped"; skippedReason?: string } = { status: "skipped" };
  const outputs: string[] = [];
  try {
    let entries: InventoryEntry[];
    try {
      entries = await lookup(event.repository);
    } catch (error) {
      if (signal.aborted) throw error;
      entries = await (refreshInventory ? refreshInventory() : lookup(event.repository));
    }
    // Attach the rejection handler immediately while cached parts deploy in parallel.
    const refreshed = refreshInventory?.().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    const seen = new Set<string>();
    const deployEntries = async (inventory: InventoryEntry[]) => {
      for (const entry of inventory) {
        if (
          entry.repository.toLowerCase() !== event.repository.toLowerCase() ||
          entry.branch !== event.defaultBranch ||
          seen.has(entry.part)
        )
          continue;
        seen.add(entry.part);
        try {
          let response = await command(executable, [entry.part], signal);
          let deployed = result(JSON.parse(response.stdout) as unknown, entry.part);
          if (
            deployed.status === "failed" &&
            deployed.reason?.startsWith("Pierdr install is locked at ")
          ) {
            await delay(60_000, undefined, { signal });
            response = await command(executable, [entry.part], signal);
            deployed = result(JSON.parse(response.stdout) as unknown, entry.part);
          }
          if (response.failed && deployed.status !== "skipped" && deployed.status !== "failed")
            throw new Error(`Dev deploy exited unsuccessfully despite ${deployed.status}`);
          console.log(
            `Deploy result ${JSON.stringify({ seq: event.seq, repository: event.repository, branch: event.defaultBranch, part: deployed.part, status: deployed.status, from: deployed.from, sha: deployed.sha, reason: deployed.reason, step: deployed.step })}`,
          );
          if (deployed.status === "skipped" || deployed.status === "failed") {
            if (deployed.status === "failed") outcome.status = "failed";
            else outcome.skippedReason ??= deployed.reason?.replace(/\s+/g, " ");
            failures.push(
              [
                `Part: ${entry.part}`,
                `Status: ${deployed.status}`,
                deployed.sha && `Deploy commit: ${deployed.sha}`,
                deployed.from && `Previous commit: ${deployed.from}`,
                deployed.step && `Step: ${deployed.step}`,
                deployed.reason && `Reason: ${deployed.reason.replace(/\s+/g, " ")}`,
              ]
                .filter(Boolean)
                .join(" | "),
            );
            if (deployed.output) {
              const truncated = deployed.output.length > 4_000;
              outputs.push(
                `Output for ${entry.part}:${truncated ? " [truncated]" : ""}\n${deployed.output.slice(-4_000)}`,
              );
            }
          }
        } catch (error) {
          if (signal.aborted) throw error;
          const reason = error instanceof Error ? error.message : String(error);
          console.log(
            `Deploy result ${JSON.stringify({ seq: event.seq, repository: event.repository, branch: event.defaultBranch, part: entry.part, status: "failed", reason })}`,
          );
          outcome.status = "failed";
          failures.push(`Part: ${entry.part}\nError: ${reason}`);
        }
      }
    };
    await deployEntries(entries);
    if (refreshed && refreshInventory) {
      const result = await refreshed;
      if ("error" in result) {
        if (signal.aborted) throw result.error;
        await deployEntries(await refreshInventory());
      } else {
        await deployEntries(result.value);
      }
    }
  } catch (error) {
    if (signal.aborted) throw error;
    onInventoryError(
      `Dev deploy inventory error:\n${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!failures.length) return undefined;
  const context = [
    outcome.status === "skipped" && outcome.skippedReason
      ? `Deploy skipped: ${outcome.skippedReason}`
      : `Deploy ${outcome.status}: ${event.repository} ${event.defaultBranch}`,
    `Repository: ${event.repository} ${event.defaultBranch}`,
    `Commit: ${after}`,
  ];
  if (before && after !== "unknown") {
    try {
      const [owner, name] = event.repository.split("/");
      for (const change of await compareCi(client, { owner, name }, before, after, signal)) {
        for (const pr of change.pullRequests)
          context.push(`PR #${pr.number} ${pr.html_url} ${change.taskIds.join(", ")} ${pr.title}`);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      context.push(
        `PR/task lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const report = [...failures, ...context, ...outputs].join("\n");
  const marker = "\n[Report truncated]";
  return {
    status: outcome.status,
    message: report.length > 100_000 ? report.slice(0, 100_000 - marker.length) + marker : report,
  };
}

/** Process each repository in order while allowing unrelated repositories to proceed during a retry. */
export async function runDeployClient(options: {
  socketPath: string;
  executable: string;
  client: CiGithubClient;
  signal: AbortSignal;
}): Promise<void> {
  let cached: InventoryEntry[] | undefined;
  let loading: Promise<InventoryEntry[]> | undefined;
  const refresh = () => {
    if (!loading) {
      loading = loadInventory(options.executable, options.signal)
        .then((entries) => {
          cached = entries;
          return entries;
        })
        .finally(() => {
          loading = undefined;
        });
    }
    return loading;
  };
  const lookup = async () => cached ?? (await refresh());
  void refresh().catch(() => {});
  while (!options.signal.aborted) {
    await new Promise<void>((resolve) => {
      const socket = createConnection(options.socketPath);
      let buffer = "";
      const pending = new Map<string, Promise<void>>();
      const received = new Set<number>();
      const abort = () => socket.destroy();
      options.signal.addEventListener("abort", abort, { once: true });
      socket.setEncoding("utf8");
      socket.on("connect", () =>
        socket.write(`${JSON.stringify({ type: "subscribe", events: ["deploy"] })}\n`),
      );
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 16 * 1024 * 1024) return socket.destroy();
        let end: number;
        while ((end = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          let value: unknown;
          try {
            value = JSON.parse(line) as unknown;
          } catch {
            socket.destroy();
            return;
          }
          if (!record(value)) continue;
          if (value.type === "deploy-result-ack" && typeof value.seq === "number") {
            received.delete(value.seq);
            continue;
          }
          if (value.type !== "deploy") continue;
          let event: GithubEvent;
          try {
            event = parseEvent(value);
          } catch {
            socket.destroy();
            return;
          }
          const key = event.repository.toLowerCase();
          if (received.has(event.seq)) continue;
          received.add(event.seq);
          const work = (pending.get(key) ?? Promise.resolve())
            .then(async () => {
              let alarm: string | undefined;
              const result = await deployEvent(
                event,
                options.executable,
                options.client,
                options.signal,
                lookup,
                refresh,
                (value) => {
                  alarm = value;
                },
              );
              if (!socket.destroyed)
                socket.write(
                  `${JSON.stringify({ type: "deploy-result", seq: event.seq, ...result, alarm })}\n`,
                );
            })
            .catch((error: unknown) => {
              if (!options.signal.aborted) console.error("Deploy client failed", error);
              socket.destroy();
            });
          pending.set(key, work);
          void work.then(() => {
            if (pending.get(key) === work) pending.delete(key);
          });
        }
      });
      socket.on("error", () => {});
      socket.on("close", () => {
        options.signal.removeEventListener("abort", abort);
        void Promise.all(pending.values()).then(() => resolve());
      });
    });
    await delay(1_000, undefined, { signal: options.signal }).catch(() => {});
  }
}
