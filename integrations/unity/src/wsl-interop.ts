import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const socketDirectory = "/run/WSL";

/** Select an interop socket by launching a harmless Windows command, not by testing socket existence. */
export async function wslInteropEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: { directory?: string; probe?: string; signal?: AbortSignal } = {},
): Promise<NodeJS.ProcessEnv> {
  const directory = options.directory ?? socketDirectory;
  const root = env.SystemRoot || "C:\\Windows";
  const probe =
    options.probe ??
    (
      await exec("wslpath", ["-u", `${root}\\System32\\cmd.exe`], {
        env,
        signal: options.signal,
        timeout: 5000,
      })
    ).stdout.trim();
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith("_interop")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    names = [];
  }
  const candidates = [
    ...new Set(
      [
        env.WSL_INTEROP,
        path.join(directory, "1_interop"),
        ...names.map((name) => path.join(directory, name)),
      ].filter((value): value is string => Boolean(value)),
    ),
  ];
  const failures: string[] = [];
  const deadline = Date.now() + 10_000;
  for (const candidate of candidates) {
    options.signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      failures.push(
        `Probe deadline reached; unattempted: ${candidates.slice(failures.length).join(", ")}`,
      );
      break;
    }
    const selected = { ...env, WSL_INTEROP: candidate };
    try {
      await exec(probe, ["/d", "/c", "exit", "0"], {
        env: selected,
        signal: options.signal,
        timeout: Math.min(3000, remaining),
        windowsHide: true,
      });
      return selected;
    } catch (error) {
      options.signal?.throwIfAborted();
      failures.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`WSL interop unavailable; attempted sockets: ${failures.join("; ") || "none"}`);
}
