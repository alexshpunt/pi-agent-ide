import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readdir, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

type Mode = "reload" | "restart";
type Result = {
  status: "reloaded" | "restarted" | "starting" | "pending" | "failed";
  error?: string;
  resultFile?: string;
  requestId?: string;
  before?: string;
  after?: string;
};
type Terminal = { address: string; name?: string; state: string; agent: string };
type Registration = { pid: number; terminal: string; socket: string };
const run = promisify(execFile);
const SOCKET_PATH_LIMIT = process.platform === "linux" ? 107 : 103;
// Room for the longest registration socket filename: `<pid>-<16 hex>.sock`.
const SOCKET_FILENAME_BYTES = 32;
const terminalId = (value: string): string => value.split("/").at(-1) ?? value;
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const errorCode = (error: unknown): string | undefined =>
  error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;

/**
 * The directory that holds reload registrations for the current TMPDIR and user.
 * Both the extension and this CLI resolve it with this function so they agree on
 * where sockets live. A long TMPDIR cannot hold a Unix socket, so fall back to a
 * short hash-named directory under /tmp.
 */
export function reloadRegistryRoot(): string {
  const uid = process.getuid?.();
  const preferred = path.join(tmpdir(), `pi-herdr-reload-${uid}`);
  if (
    Buffer.byteLength(path.join(preferred, "x".repeat(SOCKET_FILENAME_BYTES))) <= SOCKET_PATH_LIMIT
  )
    return preferred;
  const hash = createHash("sha256").update(preferred).digest("hex").slice(0, 16);
  return path.join("/tmp", `pi-herdr-reload-${uid}-${hash}`);
}

async function request(socket: string, mode: Mode): Promise<Result> {
  return await new Promise((resolve, reject) => {
    const client = createConnection(socket);
    let input = "";
    client.setTimeout(85_000, () =>
      client.destroy(new Error(`request timed out; ${mode} outcome unknown`)),
    );
    client.on("connect", () => client.write(`${mode}\n`));
    client.on("error", reject);
    client.on("data", (chunk) => {
      input += String(chunk);
      if (input.length > 4096) return client.destroy(new Error("oversized response"));
      if (!input.includes("\n")) return;
      client.end();
      try {
        const result = JSON.parse(input) as Result | null;
        if (
          !result ||
          ![mode === "reload" ? "reloaded" : "starting", "pending", "failed"].includes(
            result.status,
          ) ||
          (result.error !== undefined && typeof result.error !== "string") ||
          (result.status === "starting" &&
            (typeof result.resultFile !== "string" || typeof result.requestId !== "string"))
        )
          throw new Error("invalid response");
        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
    client.on("end", () => {
      if (!input.includes("\n")) reject(new Error("connection closed without a response"));
    });
  });
}

async function restartResult(result: Result, root: string): Promise<Result> {
  const { requestId, resultFile } = result;
  if (!requestId || !/^[a-f0-9]{32}$/.test(requestId))
    throw new Error("invalid restart request id");
  const basename = `restart-${requestId}.json`;
  const file = path.join(root, basename);
  if (resultFile !== basename && resultFile !== file)
    throw new Error("invalid restart result path");
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      let data: string;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 4096)
          throw new Error("unsafe restart result");
        data = await handle.readFile("utf8");
      } finally {
        await handle.close();
      }
      if (!data) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      const value = JSON.parse(data) as {
        requestId?: unknown;
        ok?: unknown;
        pending?: unknown;
        error?: unknown;
        beforeVersion?: unknown;
        afterVersion?: unknown;
      } | null;
      if (!value || value.requestId !== requestId || typeof value.ok !== "boolean")
        throw new Error("invalid restart result");
      let outcome: Result;
      if (
        value.ok &&
        typeof value.beforeVersion === "string" &&
        value.beforeVersion &&
        typeof value.afterVersion === "string" &&
        value.afterVersion
      ) {
        outcome = { status: "restarted", before: value.beforeVersion, after: value.afterVersion };
      } else if (!value.ok && typeof value.error === "string" && value.error) {
        outcome = { status: value.pending === true ? "pending" : "failed", error: value.error };
      } else {
        throw new Error("invalid restart result");
      }
      await unlink(file);
      return outcome;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("restart timed out; outcome unknown");
}

async function main(mode: Mode): Promise<void> {
  const root = reloadRegistryRoot();
  let terminals: Terminal[];
  try {
    const { stdout } = await run("hc", ["ls", "--json"], {
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const list = JSON.parse(stdout) as { terminals: (Terminal | null)[] } | null;
    if (!Array.isArray(list?.terminals)) throw new Error("invalid terminal list");
    terminals = list.terminals.filter(
      (t): t is Terminal =>
        t?.state === "live" && t.agent === "pi" && typeof t.address === "string",
    );
  } catch (error) {
    throw new Error(`Cannot list live Herdr agents: ${errorMessage(error)}`, { cause: error });
  }
  let files: string[] = [];
  try {
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
      throw new Error(`Unsafe reload registry: ${root}`);
    files = await readdir(root);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  const endpoints = new Map<string, string[]>();
  for (const file of files.filter((f) => /^\d+-[a-f0-9]{16}\.json$/.test(f))) {
    try {
      const entry = JSON.parse(
        await readFile(path.join(root, file), "utf8"),
      ) as Registration | null;
      if (
        !entry ||
        !Number.isSafeInteger(entry.pid) ||
        typeof entry.terminal !== "string" ||
        entry.socket !== file.replace(/\.json$/, ".sock")
      )
        continue;
      try {
        process.kill(entry.pid, 0);
      } catch (error) {
        if (errorCode(error) !== "ESRCH") throw error;
        await Promise.all(
          [file, entry.socket].map(
            async (name) => await unlink(path.join(root, name)).catch(() => {}),
          ),
        );
        continue;
      }
      const id = terminalId(entry.terminal);
      const sockets = endpoints.get(id) ?? [];
      sockets.push(path.join(root, entry.socket));
      endpoints.set(id, sockets);
    } catch {
      /* malformed or disappearing registration: listed agents remain unreachable */
    }
  }
  const outcomes = await Promise.all(
    terminals.map(async (terminal) => {
      const name = terminal.name ? `${terminal.address} (${terminal.name})` : terminal.address;
      const sockets = endpoints.get(terminalId(terminal.address)) ?? [];
      if (sockets.length === 0)
        return { name, status: "unreachable", error: "old extension or no endpoint" };
      if (sockets.length !== 1 || !sockets[0])
        return { name, status: "failed", error: "multiple reload endpoints" };
      try {
        const response = await request(sockets[0], mode);
        return {
          name,
          ...(response.status === "starting" ? await restartResult(response, root) : response),
        };
      } catch (error) {
        return { name, status: "failed", error: errorMessage(error) };
      }
    }),
  );
  const count = (status: string): number => outcomes.filter((x) => x.status === status).length;
  const completed = mode === "reload" ? "reloaded" : "restarted";
  console.log(
    `${mode === "reload" ? "Reloaded" : "Restarted"}: ${count(completed)}; pending: ${count("pending")}; failed: ${count("failed")}; not reachable: ${count("unreachable")}.`,
  );
  for (const result of outcomes) {
    if (
      mode === "restart" &&
      result.status === "restarted" &&
      "before" in result &&
      "after" in result
    )
      console.log(`${result.name}: ${result.before} → ${result.after}`);
    else if (
      result.status === "failed" ||
      result.status === "unreachable" ||
      (mode === "restart" && result.status === "pending")
    )
      console.log(`${result.name}: ${result.status}${result.error ? ` (${result.error})` : ""}`);
  }
  if (count("failed") || count("unreachable")) process.exitCode = 1;
}

export function runCli(mode: Mode = "reload"): void {
  main(mode).catch((error: unknown) => {
    console.error(`${mode === "reload" ? "Reload" : "Restart"} all failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
