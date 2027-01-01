import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/** Arguments of Node that run a module of this package from its TypeScript source. */
export function sourceProgram(module: string): string[] {
  return ["--import", import.meta.resolve("@oxc-node/core/register"), fileURLToPath(module)];
}

/** Sends a signal to the background processes that keep their files in this directory. */
export async function signalChatProcesses(directory: string, signal: string): Promise<void> {
  await promisify(execFile)("pkill", [`-${signal}`, "-f", `main.ts .*${directory}`]).catch(
    (error: { code: number }) => {
      // The code 1 means that no process matches.
      if (error.code !== 1) throw error;
    },
  );
}

/** Each running background process has a socket. */
export async function chatSockets(directory: string): Promise<string[]> {
  return (await readdir(directory, { recursive: true })).filter((name) => name.endsWith(".sock"));
}
