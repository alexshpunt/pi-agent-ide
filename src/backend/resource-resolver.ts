import { CONTENT_FILE_HEAD_BYTES } from "pi-agent-resource";

import type {
  AgentContent,
  ContentHost,
  ContentRemoteFile,
  ResourceByteRead,
  ResourceOperationContext,
  ResourceResolver,
} from "pi-agent-resource";
import { textFromAgentContent } from "pi-agent-text";

import type { SshBackendRegistry } from "./registry.ts";
import { SshBackendError } from "./ssh.ts";

/** Bridge configured SSH targets to existing content hosts and read/editor resolver registries. */
export function createSshResourceResolver(
  registry: SshBackendRegistry,
  // A host from an older pi-agent-resource has no `convertRemoteFile`.
  contentHost: Pick<ContentHost, "convert"> & Partial<Pick<ContentHost, "convertRemoteFile">>,
  capability: "read" | "write",
): ResourceResolver {
  return {
    id: "ssh",
    async tryResolve(source, context) {
      try {
        const resolved = registry.resolve(source, context.cwd);
        if (!resolved) return { kind: "not-handled" };
        const { backend, location } = resolved;
        let directory = false;
        let size = 0;
        let head: Buffer | undefined;
        // A writable resource always loads the bytes: a later write compares the file with them.
        const headBytes =
          capability === "read" && contentHost.convertRemoteFile
            ? CONTENT_FILE_HEAD_BYTES
            : undefined;
        try {
          const info = await backend.stat(location.path, context, { headBytes });
          directory = info.kind === "directory";
          size = info.size;
          head = "head" in info ? info.head : undefined;
        } catch (error) {
          if (!(error instanceof SshBackendError) || error.code !== "ENOENT") throw error;
        }
        let version: string | null | undefined;
        let sourceBytes: Uint8Array | undefined;
        let names: readonly string[] | undefined;
        const snapshot = async (operationContext: ResourceOperationContext) => {
          try {
            const current = await backend.read(location.path, operationContext);
            version = current.version;
            return current.bytes;
          } catch (error) {
            if (error instanceof SshBackendError && error.code === "ENOENT") version = null;
            throw error;
          }
        };
        const remoteFile = (head: Uint8Array): ContentRemoteFile => ({
          source: location.source,
          machine: `SSH target ${backend.target.id}`,
          size,
          head,
          run: (program, args, options) => backend.runOnFile(program, location.path, args, options),
        });
        const read = async (operationContext: ResourceOperationContext): Promise<AgentContent> => {
          sourceBytes = undefined;
          names = undefined;
          if (directory) {
            const entries = await backend.list(location.path, operationContext);
            names = entries.map((entry) =>
              entry.kind === "directory" ? `${entry.name}/` : entry.name,
            );
            const rows = entries.map(
              (entry) =>
                `  ${entry.kind === "directory" ? "📁" : entry.kind === "file" ? "📄" : "🔗"} ${entry.name}`,
            );
            return [
              {
                type: "text" as const,
                text: [`📁 ${location.source}/`, ...(rows.length ? ["", ...rows] : [])].join("\n"),
              },
            ];
          }
          if (head !== undefined) {
            const content = await contentHost.convertRemoteFile?.(
              remoteFile(head),
              operationContext,
            );
            if (content !== undefined) return content;
          }
          sourceBytes = await snapshot(operationContext);
          return contentHost.convert(
            { source: location.source, bytes: sourceBytes },
            operationContext,
          );
        };
        // One stream sends the whole window, and the target rejects it if the file changes meanwhile.
        const readBytes: ResourceByteRead = async (offset, limit, operationContext) => {
          const range = await backend.readRange(location.path, offset, limit, operationContext);
          return { bytes: range.bytes, byteOffset: range.offset, totalBytes: range.totalBytes };
        };
        if (capability === "read" || directory)
          return {
            kind: "resolved",
            resource: {
              source: location.source,
              link: location.source,
              read,
              get sourceBytes() {
                return sourceBytes;
              },
              get entries() {
                return names;
              },
              ...(directory ? {} : { readBytes }),
            },
          };
        return {
          kind: "resolved",
          resource: {
            source: location.source,
            link: location.source,
            read,
            readBytes,
            get sourceBytes() {
              return sourceBytes;
            },
            async write(content, operationContext) {
              const text = textFromAgentContent(content);
              if (version === undefined) {
                try {
                  await snapshot(operationContext);
                } catch (error) {
                  if (!(error instanceof SshBackendError) || error.code !== "ENOENT") throw error;
                }
              }
              if (version === undefined)
                throw new SshBackendError("SNAPSHOT_REQUIRED", location.source, "not-applied");
              version = await backend.write(
                location.path,
                Buffer.from(text, "utf8"),
                version,
                operationContext,
              );
            },
          },
        };
      } catch (error) {
        return { kind: "failed", error };
      }
    },
  };
}
