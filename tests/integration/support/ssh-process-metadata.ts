import { findSshProcessMetadata } from "agent-ide-axi/backend/process-metadata";
import type { SshBackendRegistry } from "agent-ide-axi/backend/registry";
import { SshBackendError } from "agent-ide-axi/backend/ssh";

export { findSshProcessMetadata };

/** Check one fixture-owned PID when verifying cleanup; this is not process discovery. */
export async function readSshProcessMetadata(
  registry: SshBackendRegistry,
  scope: string,
  pid: number,
  signal?: AbortSignal,
) {
  const snapshot = await findSshProcessMetadata(registry, scope, pid, signal);
  if (snapshot === undefined) throw new SshBackendError("ENOENT", scope, "not-applied");
  return [snapshot];
}
