import { execFile } from "node:child_process";
import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { reloadRegistryRoot } from "./reload-registry.ts";

type Result = { status: "reloaded" | "pending" | "failed"; error?: string };
type Terminal = { address: string; name?: string; state: string; agent: string };
type Registration = { pid: number; terminal: string; socket: string };
const run = promisify(execFile);
const terminalId = (value: string): string => value.split("/").at(-1) ?? value;
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const errorCode = (error: unknown): string | undefined =>
  error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;

async function request(socket: string): Promise<Result> {
  return await new Promise((resolve, reject) => {
    const client = createConnection(socket);
    let input = "";
    client.setTimeout(85_000, () =>
      client.destroy(new Error("request timed out; reload outcome unknown")),
    );
    client.on("connect", () => client.write("reload\n"));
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
          !["reloaded", "pending", "failed"].includes(result.status) ||
          (result.error !== undefined && typeof result.error !== "string")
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

async function main(): Promise<void> {
  const root = reloadRegistryRoot();
  let terminals: Terminal[];
  try {
    const { stdout } = await run("circus", ["ls", "--json"], {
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
        return { name, ...(await request(sockets[0])) };
      } catch (error) {
        return { name, status: "failed", error: errorMessage(error) };
      }
    }),
  );
  const count = (status: string): number => outcomes.filter((x) => x.status === status).length;
  console.log(
    `Reloaded: ${count("reloaded")}; pending: ${count("pending")}; failed: ${count("failed")}; not reachable: ${count("unreachable")}.`,
  );
  for (const result of outcomes) {
    if (result.status === "failed" || result.status === "unreachable")
      console.log(`${result.name}: ${result.status}${result.error ? ` (${result.error})` : ""}`);
  }
  if (count("failed") || count("unreachable")) process.exitCode = 1;
}

export function runCli(): void {
  main().catch((error: unknown) => {
    console.error(`Reload all failed: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
