import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Host } from "agent-ide-host";
import { createJiti } from "jiti";

import { agentDirectoryOf } from "#src/settings/agent-directory.ts";
import { installedPackages, type ScriptPackage } from "./installed.ts";

/** The first script of a chat waits for the packages. The first load after an update compiles them. */
const LIMIT_MS = 10_000;

/**
 * Lets the installed packages add their addresses. Each one runs its own code, so one that fails or
 * hangs only loses its own addresses, and the agent gets the reason.
 */
export async function registerPackages(host: Host, limitMs: number = LIMIT_MS): Promise<void> {
  const packages = await installedPackages(agentDirectoryOf(process.env), os.homedir());
  if (packages.length === 0) return;
  const { PUBLIC_API } = await import("./public-api.ts");
  // It compiles TypeScript, also below node_modules, where Node refuses to do it.
  const loader = createJiti(import.meta.url, { virtualModules: PUBLIC_API });
  await Promise.all(
    packages.map(async (installed) => {
      const limit = new AbortController();
      try {
        await Promise.race([
          register(host, installed, (file) => loader.import(file, { default: true })),
          delay(limitMs, undefined, { signal: limit.signal }).then(() => {
            throw new Error(`It was not ready after ${limitMs / 1000} seconds.`);
          }),
        ]);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        host.sendMessage({
          customType: "package-failed",
          content: `The addresses of the package ${installed.name} are off. ${reason}`,
          display: true,
        });
      } finally {
        limit.abort();
      }
    }),
  );
}

async function register(
  host: Host,
  { folder, entry }: ScriptPackage,
  load: (file: string) => Promise<unknown>,
): Promise<void> {
  if (typeof entry !== "string")
    throw new Error("The key codemode in its package.json must be the path of a file.");
  const setUp = (await load(path.resolve(folder, entry))) as ((host: Host) => unknown) | undefined;
  if (typeof setUp !== "function")
    throw new Error(`${entry} must export a function as its default export.`);
  await setUp(host);
}
