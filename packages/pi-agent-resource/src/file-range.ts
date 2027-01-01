import { open, stat } from "node:fs/promises";

import type { ResourceByteRange } from "./resource.ts";

/** Bytes of a local file for `readBytes` of a resource. A negative offset counts from the end. */
export async function readFileRange(
  filePath: string,
  offset: number,
  limit: number | undefined,
): Promise<ResourceByteRange> {
  const stats = await stat(filePath);
  // A pipe or a device has no size, and opening it could wait forever.
  if (!stats.isFile()) throw new Error(`${filePath} is not a regular file`);
  const handle = await open(filePath, "r");
  try {
    const { size } = stats;
    const start = Math.min(size, Math.max(0, offset < 0 ? size + offset : offset));
    const bytes = Buffer.alloc(Math.min(limit ?? size, size - start));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, start + length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return { bytes: bytes.subarray(0, length), byteOffset: start, totalBytes: size };
  } finally {
    await handle.close();
  }
}
