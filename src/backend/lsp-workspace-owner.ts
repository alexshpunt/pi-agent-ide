import path from "node:path";
import {
  filesContainingArguments,
  filesContainingOutput,
  type LspWorkspaceOwner,
} from "#src/plugins/pi-agent-ide-lsp/index.ts";
import { remoteLocation } from "agent-ide-axi/backend/identity";
import type { SshBackendRegistry } from "agent-ide-axi/backend/registry";
import { SshBackendError } from "agent-ide-axi/backend/ssh";
import { createSshLspTransport } from "./lsp-transport.ts";
import { missingSshExecutable } from "agent-ide-axi/backend/process-environment";

/** Workspace reads, marker checks and stdio remain on their configured SSH owner. */
export function createSshLspWorkspaceOwner(registry: SshBackendRegistry): LspWorkspaceOwner {
  const resolve = (source: string) => {
    const owner = registry.resolve(source);
    if (!owner) throw new SshBackendError("UNSUPPORTED_SOURCE", source, "not-applied");
    return owner;
  };
  return {
    transport: (rootUri) => createSshLspTransport(registry, rootUri),
    async readText(source, signal) {
      const owner = resolve(source);
      return (await owner.backend.read(owner.location.path, { signal })).bytes.toString("utf8");
    },
    async readSnapshot(source, signal) {
      const owner = resolve(source);
      const snapshot = await owner.backend.read(owner.location.path, { signal });
      return { content: snapshot.bytes.toString("utf8"), version: snapshot.version };
    },
    async readBytes(source, signal) {
      const owner = resolve(source);
      return (await owner.backend.read(owner.location.path, { signal })).bytes;
    },
    async exists(source, signal) {
      const owner = resolve(source);
      try {
        await owner.backend.stat(owner.location.path, { signal });
        return true;
      } catch (error) {
        if (error instanceof SshBackendError && error.code === "ENOENT") return false;
        throw error;
      }
    },
    async isFile(source, signal) {
      const owner = resolve(source);
      return (await owner.backend.stat(owner.location.path, { signal })).kind === "file";
    },
    async entries(source, signal) {
      const owner = resolve(source);
      return (await owner.backend.list(owner.location.path, { signal })).map((entry) => ({
        name: entry.name,
        kind: entry.kind === "symlink" ? "other" : entry.kind,
      }));
    },
    async filesContaining(root, word, extensions, signal) {
      const owner = resolve(root);
      const result = await owner.backend
        .execute("rg", [...filesContainingArguments(word, extensions)], owner.location.path, {
          signal,
        })
        .catch((error: unknown) => {
          throw missingSshExecutable(error, "rg", owner.location.target);
        });
      // ripgrep exits with 1 when no file matches.
      if (result.exitCode !== 0 && result.exitCode !== 1)
        throw new Error(
          `Listing files that contain ${word} on ${owner.location.target} failed: ${result.stderr.toString("utf8")}`,
        );
      return filesContainingOutput(result.stdout.toString("utf8")).map(
        (file) =>
          remoteLocation(
            owner.location.target,
            path.posix.join(owner.location.path, file),
            owner.backend.target.os,
          ).source,
      );
    },
  };
}
