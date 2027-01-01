import type { Host } from "pi-agent-ide/api/source";
import { MemoryError } from "#agent-data/memory/address.ts";
import { MemoryDomain } from "#agent-data/memory/domain.ts";
import { openMemory } from "#agent-data/memory/open.ts";
import { installMemorySource, type OpenMemory } from "#agent-data/memory/source.ts";
import { registerTaskState } from "#agent-data/task-state/extension.ts";

/** Gives `task://` and `memory://` to the scripts of agents that run without Pi. */
export default async function agentData(host: Host): Promise<void> {
  let isOn = false;
  let getMemory: () => OpenMemory | undefined = () => undefined;
  const unavailable = (detail: string) => () => {
    throw new MemoryError("MEMORY_UNAVAILABLE", "", detail);
  };
  host.on("session_start", async (_event, { cwd, sessionManager }) => {
    // A script that uses the memory gets this reason, unless the store opens.
    getMemory = unavailable(
      "Check pi-agent-data.json, pi-agent-memory.json and the path of the store.",
    );
    const opened = await openMemory(cwd, { session: () => sessionManager.getSessionId() });
    if (opened.kind === "unavailable") getMemory = unavailable(opened.detail);
    else if (opened.kind === "none") getMemory = () => undefined;
    else {
      const memory = { domain: new MemoryDomain(opened.provider), root: opened.root };
      getMemory = () => memory;
      isOn = true;
    }
  });
  await registerTaskState(host);
  await installMemorySource(
    host,
    () => getMemory(),
    () => isOn,
  );
}
