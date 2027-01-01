import type { Host } from "agent-ide-host";

import { helpersOf } from "./helpers.ts";
import {
  agentIdeProcessRegistry,
  type AgentIdeProcessRegistry,
  type RecoveryProvider,
} from "./registry.ts";

/** The processes of this session, and the agents that it started with `circus`. */
export default function registerProcesses(host: Host): AgentIdeProcessRegistry {
  const terminal = process.env.HC_TERMINAL_ID;
  if (terminal)
    host.events.on("agent-ide:recovery-providers", (request) => {
      const { provide } = request as { provide: (provider: RecoveryProvider) => void };
      provide({ id: "circus", list: () => helpersOf(terminal) });
    });
  return agentIdeProcessRegistry(host);
}
