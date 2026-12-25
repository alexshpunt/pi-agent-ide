import path from "node:path";
import { vi } from "vitest";
import { createLocalProviders, type LocalProviders } from "#agent-data/local/index.ts";
import type { Opened } from "#agent-data-tests/contract/tasks.ts";
import { gitRepository, temporaryFolder } from "#agent-data-tests/support.ts";

// Every change in a Git folder runs several Git processes; the repository's shared config has no override.
vi.setConfig({ testTimeout: 60_000 });

export async function openGit(): Promise<{
  providers: LocalProviders;
  repository: string;
  dispose: () => Promise<void>;
}> {
  const { repository, folder, dispose } = await gitRepository("git");
  return {
    providers: createLocalProviders({ folder, taskPrefix: "AGENT", session: () => "s-1" }),
    repository,
    dispose,
  };
}

export async function openPlain(): Promise<{
  providers: LocalProviders;
  dispose: () => Promise<void>;
}> {
  const { folder, dispose } = await temporaryFolder("plain");
  return {
    providers: createLocalProviders({
      folder: path.join(folder, "nested", "data"),
      taskPrefix: "AGENT",
    }),
    dispose,
  };
}

export const modes = [
  { label: "local provider in a Git folder", open: openGit },
  { label: "local provider in a plain folder", open: openPlain },
] as const;

type Domain = "tasks" | "state" | "milestones" | "memory";

/** Open a fresh local provider of one domain for a contract suite. */
export function opener<K extends Domain>(
  mode: (typeof modes)[number],
  key: K,
): () => Promise<Opened<LocalProviders[K]>> {
  return async () => {
    const { providers, dispose } = await mode.open();
    return { provider: providers[key], dispose };
  };
}
