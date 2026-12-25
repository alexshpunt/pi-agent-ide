import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { URI } from "vscode-uri";
import { expect, onTestFinished, test } from "vitest";

import { resolveToolConfigPaths } from "pi-agent-ide/api/tool-config";

import { LspClient } from "./client.ts";
import { parseLspConfig } from "./registry.ts";

// The processes are read from /proc.
const available = (() => {
  if (process.platform !== "linux") return false;
  try {
    execFileSync("typescript-language-server", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Command lines of the tsserver processes that run in a directory. */
async function tsservers(cwd: string): Promise<string[][]> {
  const found = await Promise.all(
    (await readdir("/proc")).map(async (pid) => {
      try {
        if ((await readlink(`/proc/${pid}/cwd`)) !== cwd) return undefined;
        const argv = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0");
        return argv.some((part) => part.endsWith("tsserver.js")) ? argv : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  return found.filter((argv) => argv !== undefined);
}

test.skipIf(!available)(
  "the built-in TypeScript server runs one tsserver that installs no types",
  async () => {
    const file = resolveToolConfigPaths(process.cwd(), "lsp-servers").builtIn;
    const shipped = parseLspConfig(JSON.parse(await readFile(file, "utf8"))).servers[
      "typescript-language-server"
    ];
    await mkdir(".tmp/typescript-server-options", { recursive: true });
    const cwd = await realpath(await mkdtemp(".tmp/typescript-server-options/project-"));
    await writeFile(path.join(cwd, "package.json"), "{}\n");
    const client = new LspClient({
      serverId: "typescript-language-server",
      rootUri: URI.file(cwd).toString(),
      command: shipped?.command ?? [],
      ...(shipped?.initializationOptions && { initOptions: shipped.initializationOptions }),
    });
    onTestFinished(async () => {
      await client.dispose();
      await rm(cwd, { recursive: true, force: true });
    });

    await client.start();

    const servers = await tsservers(cwd);
    expect(servers).toHaveLength(1);
    expect(servers[0]).toContain("--disableAutomaticTypingAcquisition");
  },
  30_000,
);
