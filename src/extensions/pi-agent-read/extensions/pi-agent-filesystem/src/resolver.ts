import { readdirSync, realpathSync, statSync } from "node:fs";
import { mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CONTENT_FILE_HEAD_BYTES, ResourceError } from "pi-agent-resource";
import { textFromAgentContent } from "pi-agent-text";

import { withFileWriteLock } from "./file-write-lock.ts";
import { replaceFileContent } from "./replace-file.ts";

import type {
  ContentHost,
  ResourceByteRange,
  ResourceResolutionAttempt,
  ResourceResolver,
  ResourceResolverContext,
} from "pi-agent-resource";

// A host from an older pi-agent-resource has no `convertFile`.
type FilesystemContentHost = Pick<ContentHost, "convert"> &
  Partial<Pick<ContentHost, "convertFile">>;
type FilesystemCapability = "read" | "write";

export function createFilesystemReadResolver(contentHost: FilesystemContentHost): ResourceResolver {
  return createFilesystemResolver("read", contentHost);
}

export function createFilesystemWriteResolver(
  contentHost: FilesystemContentHost,
): ResourceResolver {
  return createFilesystemResolver("write", contentHost);
}

function createFilesystemResolver(
  capability: FilesystemCapability,
  contentHost: FilesystemContentHost,
): ResourceResolver {
  return {
    id: "filesystem",
    tryResolve(source, context) {
      return Promise.resolve(resolveFilesystemSource(source, context, capability, contentHost));
    },
  };
}

function resolveFilesystemSource(
  source: string,
  context: ResourceResolverContext,
  capability: FilesystemCapability,
  contentHost: FilesystemContentHost,
): ResourceResolutionAttempt {
  if (source.length === 0) {
    return { kind: "failed", error: new TypeError("Filesystem source must not be empty") };
  }

  if (!isFilesystemSource(source)) {
    return { kind: "not-handled" };
  }

  if (context.signal?.aborted === true) {
    return { kind: "failed", error: abortError() };
  }

  const filePath = source.startsWith("file://")
    ? realpathSync(fileURLToPath(new URL(source)))
    : path.resolve(context.cwd, source);
  const link = pathToFileURL(filePath).href;
  const isDirectory = (() => {
    try {
      return statSync(filePath).isDirectory();
    } catch {
      return false;
    }
  })();
  // undefined is unread; null is an observed absence.
  let sourceBytes: Uint8Array | null | undefined;
  let entries: readonly string[] | undefined;
  const read = async ({ signal }: { readonly signal?: AbortSignal }) => {
    sourceBytes = undefined;
    entries = undefined;
    if (isDirectory)
      return readDirectoryContent(filePath, signal, (names) => {
        entries = names;
      });
    // A writable resource always loads the bytes: a later write compares the file with them.
    if (capability === "read") {
      const content = await convertFromPath(filePath, contentHost, signal);
      if (content !== undefined) return content;
    }
    return readFilesystemContent(filePath, contentHost, signal, (bytes) => {
      sourceBytes = bytes;
    }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") sourceBytes = null;
      throw error;
    });
  };
  const resource = {
    source: filePath,
    link,
    read,
    get sourceBytes() {
      return sourceBytes ?? undefined;
    },
    get entries() {
      return entries;
    },
  };

  if (isDirectory) return { kind: "resolved", resource };
  if (capability === "read") {
    return {
      kind: "resolved",
      resource: {
        ...resource,
        get sourceBytes() {
          return sourceBytes ?? undefined;
        },
        get entries() {
          return entries;
        },
        readBytes: (offset, limit) => readFileRange(filePath, offset, limit),
      },
    };
  }

  return {
    kind: "resolved",
    resource: {
      ...resource,
      get sourceBytes() {
        return sourceBytes ?? undefined;
      },
      async write(content, operationContext) {
        throwIfAborted(operationContext.signal);
        const text = textFromAgentContent(content);
        await mkdir(path.dirname(filePath), { recursive: true });
        throwIfAborted(operationContext.signal);
        await withFileWriteLock(filePath, operationContext.signal, async () => {
          // Another process may have written the file since this edit read it. Writing now
          // would drop that change, so refuse and let the editor apply the edit again.
          const expected = sourceBytes;
          if (expected !== undefined) {
            const current = await readFile(filePath).catch((error: unknown) => {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
              throw error;
            });
            if (expected === null ? current !== undefined : !current?.equals(expected))
              throw new ResourceError("RESOURCE_CHANGED", filePath, "not-applied");
          }
          const bytes = Buffer.from(text, "utf8");
          await replaceFileContent(filePath, bytes, operationContext.signal);
          sourceBytes = bytes;
        });
      },
    },
  };
}

function readDirectoryContent(
  filePath: string,
  signal: AbortSignal | undefined,
  capture: (entries: readonly string[]) => void,
) {
  throwIfAborted(signal);

  const entries = readdirSync(filePath, { withFileTypes: true });
  const lines = [`📁 ${filePath}/`];

  if (entries.length > 0) {
    lines.push("");
  }

  for (const entry of entries) {
    const icon = entry.isDirectory() ? "📁" : entry.isFile() ? "📄" : "🔗";
    lines.push(`  ${icon} ${entry.name}`);
  }

  capture(entries.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)));
  return [{ type: "text" as const, text: lines.join("\n") }] as const;
}

async function readFilesystemContent(
  filePath: string,
  contentHost: FilesystemContentHost,
  signal: AbortSignal | undefined,
  capture: (bytes: Uint8Array) => void,
) {
  throwIfAborted(signal);
  // A write truncates the file before it writes the new text; reading under the same lock never
  // sees another Pi process's half-written file.
  const bytes = await withFileWriteLock(filePath, signal, () =>
    readFile(filePath, {
      encoding: null,
      ...(signal !== undefined && { signal }),
    }),
  );
  throwIfAborted(signal);
  capture(bytes);
  return contentHost.convert({ source: filePath, bytes }, signal === undefined ? {} : { signal });
}

/**
 * Content of a file a converter opens by itself; undefined when the file has to be loaded. It
 * takes no write lock: the lock guards text writes, which no converter claims from a path, and a
 * probe can outlast the age at which another process breaks the lock.
 */
async function convertFromPath(
  filePath: string,
  contentHost: FilesystemContentHost,
  signal: AbortSignal | undefined,
) {
  if (contentHost.convertFile === undefined) return undefined;
  // Only a regular file can be opened twice: the head taken from a pipe would be lost. Errors
  // such as a missing file are left to the read that follows.
  const stats = await stat(filePath).catch(() => undefined);
  if (!stats?.isFile()) return undefined;
  const head = await readFileHead(filePath, Math.min(stats.size, CONTENT_FILE_HEAD_BYTES));
  throwIfAborted(signal);
  return contentHost.convertFile(
    { source: filePath, path: filePath, size: stats.size, head },
    signal === undefined ? {} : { signal },
  );
}

async function readFileRange(
  filePath: string,
  offset: number,
  limit: number | undefined,
): Promise<ResourceByteRange> {
  const stats = await stat(filePath);
  // A pipe or a device has no size, and opening it could wait forever.
  if (!stats.isFile()) throw new Error(`${filePath} is not a regular file`);
  // As for the whole file: no other Pi process is in the middle of a write.
  return withFileWriteLock(filePath, undefined, async () => {
    const handle = await open(filePath, "r");
    try {
      const { size } = stats;
      const start = Math.min(size, Math.max(0, offset < 0 ? size + offset : offset));
      const bytes = Buffer.alloc(Math.min(limit ?? size, size - start));
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(
          bytes,
          length,
          bytes.length - length,
          start + length,
        );
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      return { bytes: bytes.subarray(0, length), byteOffset: start, totalBytes: size };
    } finally {
      await handle.close();
    }
  });
}

async function readFileHead(filePath: string, length: number): Promise<Uint8Array> {
  const head = Buffer.alloc(length);
  const handle = await open(filePath, "r");
  try {
    const { bytesRead } = await handle.read(head, 0, length, 0);
    return head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function isFilesystemSource(source: string): boolean {
  if (/^[A-Za-z]:[\\/]/u.test(source)) {
    return true;
  }

  if (source.startsWith("file://")) {
    return true;
  }

  return !/^[A-Za-z][A-Za-z\d+.-]*:/u.test(source);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortError();
  }
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}
