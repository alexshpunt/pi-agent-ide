import { readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hcIn } from "#agent-data/circus/client.ts";
import { CircusMemoryProvider } from "#agent-data/circus/memory.ts";
import { resolveConfig } from "#agent-data/config.ts";
import { LocalMemoryProvider, LocalStore } from "#agent-data/local/index.ts";
import { MEMORY_FOLDER } from "#agent-data/local/memory.ts";
import type { MemoryProvider } from "#agent-data/providers.ts";
import { providersFor } from "#agent-data/resolve.ts";

/** `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-agent-memory.json`, the config of the standalone pi-agent-memory. */
export function legacyConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(agentFolder(env), "pi-agent-memory.json");
}

function agentFolder(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

/**
 * The store folders that the legacy `pi-agent-memory.json` lists for the project whose canonical
 * working directory is `cwd`; undefined when the file or the entry is missing. The legacy file
 * names a project by exactly that directory, with up to eight absolute store paths.
 */
export async function legacyStores(
  cwd: string,
  file: string = legacyConfigPath(),
): Promise<readonly string[] | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
  const { projects } = JSON.parse(raw) as { projects?: unknown };
  if (!projects || typeof projects !== "object" || Array.isArray(projects)) {
    throw new Error("Expected a projects object.");
  }
  const canonical = await realpath(cwd);
  if (!Object.hasOwn(projects, canonical)) return undefined;
  const roots = (projects as Record<string, unknown>)[canonical];
  if (
    !Array.isArray(roots) ||
    roots.length > 8 ||
    roots.some((root) => typeof root !== "string" || !path.isAbsolute(root))
  ) {
    throw new Error("Expected up to eight absolute store paths for this project.");
  }
  return roots.length > 0 ? (roots as string[]) : undefined;
}

async function real(folder: string): Promise<string> {
  try {
    return await realpath(folder);
  } catch {
    return folder;
  }
}

export type OpenedMemory =
  | { readonly kind: "none" }
  | { readonly kind: "unavailable"; readonly detail: string }
  | {
      readonly kind: "ready";
      readonly provider: MemoryProvider;
      /** The real folder that holds the record files. Circus has no such files. */
      readonly root: string | undefined;
      readonly source: "config" | "legacy" | "circus";
    };

/**
 * The memory of the project that holds `cwd`: the provider chosen by `pi-agent-data.json`,
 * or, while that file leaves memory at `default`, the store of the legacy `pi-agent-memory.json`
 * used in place (its folder holds the catalogs directly).
 */
export async function openMemory(
  cwd: string,
  options: {
    readonly session?: () => string | undefined;
    readonly file?: string;
    readonly legacyFile?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly hc?: typeof hcIn;
  } = {},
): Promise<OpenedMemory> {
  const session = options.session ? { session: options.session } : {};
  const config = await resolveConfig(cwd, {
    ...(options.file ? { file: options.file } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  if (config.providers.memory === "local" && config.local) {
    const provider = providersFor(config, session).memory;
    if (provider) {
      const root = path.join(
        await real(config.local.folder),
        config.local.memoryFolder ?? MEMORY_FOLDER,
      );
      return { kind: "ready", provider, root: await real(root), source: "config" };
    }
  }
  if (config.providers.memory === "circus") {
    const newCatalogs = path.join(agentFolder(options.env), "cache", "circus-new-catalogs.json");
    const provider = new CircusMemoryProvider((options.hc ?? hcIn)(cwd), newCatalogs);
    return { kind: "ready", provider, root: undefined, source: "circus" };
  }
  if (config.providers.memory !== "default") return { kind: "none" };
  const stores = await legacyStores(cwd, options.legacyFile ?? legacyConfigPath(options.env));
  if (!stores) return { kind: "none" };
  const [store] = stores;
  if (stores.length !== 1) {
    return { kind: "unavailable", detail: "configure one store per project" };
  }
  const root = await realpath(store);
  const provider = new LocalMemoryProvider(new LocalStore({ folder: root, ...session }), {
    prefix: "",
  });
  return { kind: "ready", provider, root, source: "legacy" };
}
