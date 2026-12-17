import path from "node:path";
import type { ToolConfigLayerAccess } from "#src/api/tool-config.ts";
import { remoteLocation } from "./identity.ts";
import type { SshBackendRegistry } from "./registry.ts";
import { SshBackendError } from "./ssh.ts";
import { targetOs } from "./ssh-transport.ts";

/** Read project and user-global tool settings on the selected target; no startup connection. */
export function createSshToolConfigAccess(
  registry: SshBackendRegistry,
  signal?: AbortSignal,
): ToolConfigLayerAccess {
  return {
    async paths(projectRoot, name, requestSignal = signal) {
      requestSignal?.throwIfAborted();
      const owner = registry.resolve(projectRoot);
      if (!owner) throw new SshBackendError("UNSUPPORTED_SOURCE", projectRoot, "not-applied");
      // The pooled file worker resolves these paths on the owner without exposing its environment.
      const value = await owner.backend.temporaryEnvironment({ signal: requestSignal });
      const os = targetOs(owner.backend.target);
      const native = (directory: string) =>
        remoteLocation(owner.location.target, directory, os).path;
      const directory = value.agentDirectory
        ? native(value.agentDirectory)
        : path.posix.join(native(value.home), ".pi", "agent");
      return {
        project: remoteLocation(
          owner.location.target,
          path.posix.join(owner.location.path, ".pi", "pi-agent-ide", `${name}.json`),
        ).source,
        global: remoteLocation(
          owner.location.target,
          path.posix.join(directory, "extensions", "pi-agent-ide", `${name}.json`),
        ).source,
      };
    },
    async readText(source, requestSignal = signal) {
      requestSignal?.throwIfAborted();
      const owner = registry.resolve(source);
      if (!owner) throw new SshBackendError("UNSUPPORTED_SOURCE", source, "not-applied");
      return (
        await owner.backend.read(owner.location.path, { signal: requestSignal })
      ).bytes.toString("utf8");
    },
  };
}
