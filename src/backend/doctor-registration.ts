import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerDoctorWithOwner } from "#src/doctor/extension.ts";
import { resolvePiAgentIdeExtensionsConfigPaths } from "agent-ide-axi/settings/extensions-config";
import { readSshTargets, resolveSshConfigPaths } from "agent-ide-axi/backend/config";
import { createSshDoctorWorkspace } from "./doctor-workspace.ts";
import { SshBackendRegistry } from "agent-ide-axi/backend/registry";

/** Connect Doctor to explicit configured projects without any SSH probe during local startup. */
export default async function registerOwnedDoctor(pi: ExtensionAPI): Promise<void> {
  const registry = new SshBackendRegistry(
    await readSshTargets(resolveSshConfigPaths(resolvePiAgentIdeExtensionsConfigPaths())),
  );
  await registerDoctorWithOwner(pi, (source) =>
    source.startsWith("ssh://")
      ? createSshDoctorWorkspace(registry, source)
      : Promise.resolve(undefined),
  );
}
