import type { Host } from "pi-agent-ide/api/source";
import { MemoryDomain } from "#agent-data/memory/domain.ts";
import { openMemory } from "#agent-data/memory/open.ts";
import { installMemorySource, type OpenMemory } from "#agent-data/memory/source.ts";
import { registerTaskState } from "#agent-data/task-state/extension.ts";

/** Gives `task://` and `memory://` to the scripts of agents that run without Pi. */
export default async function agentData(host: Host): Promise<void> {
  let memory: OpenMemory | undefined;
  host.on("session_start", async (_event, { cwd, sessionManager }) => {
    memory = undefined;
    const opened = await openMemory(cwd, { session: () => sessionManager.getSessionId() });
    if (opened.kind === "ready")
      memory = { domain: new MemoryDomain(opened.provider), root: opened.root };
  });
  await registerTaskState(host);
  await installMemorySource(host, () => memory);
}
