import type { Host } from "agent-ide-host";
import { registerWebWithOwner } from "pi-agent-web";
import { resolvePiAgentIdeExtensionsConfigPaths } from "#src/settings/extensions-config.ts";
import { readSshTargets, resolveSshConfigPaths } from "./config.ts";
import { SshBackendRegistry } from "./registry.ts";
import { createSshWebResolver } from "./web-owner.ts";

/** Register explicit target web reads without changing the egress of ordinary URLs. */
export default async function registerOwnedWeb(host: Host): Promise<void> {
  const registry = new SshBackendRegistry(
    await readSshTargets(resolveSshConfigPaths(resolvePiAgentIdeExtensionsConfigPaths())),
  );
  await registerWebWithOwner(host, (host) => createSshWebResolver(host, registry));
}
