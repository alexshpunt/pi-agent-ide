import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** The directory of a background program in the temporary directory; only this user can use it. */
export function privateDirectory(program: string): string {
  return path.join(os.tmpdir(), `${program}-${currentUid()}`);
}

/** Creates the directory, and refuses one that another user owns or can enter. */
export async function preparePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Windows gives the temporary directory of a user only to this user.
  if (process.platform === "win32") return;
  const stats = await lstat(directory);
  if (!stats.isDirectory() || stats.uid !== currentUid() || (stats.mode & 0o077) !== 0)
    throw new Error(`The directory is not private: ${directory}`);
}

/** The address of a socket of this user: a file in the directory, or a named pipe on Windows. */
export function privateSocket(program: string, directory: string, key: string): string {
  return process.platform === "win32"
    ? `\\\\.\\pipe\\${program}-${shortHash(currentUserName())}-${key}`
    : path.join(directory, `${key}.sock`);
}

/** Connects, or gives undefined when no process listens on the socket. */
export function connectSocket(
  address: string,
  signal?: AbortSignal,
): Promise<net.Socket | undefined> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = net.connect(address);
    socket.once("connect", () => {
      socket.removeAllListeners("error");
      socket.on("error", () => void 0);
      resolve(socket);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(undefined);
      else reject(error);
    });
  });
}

export function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

/** Numeric id of the process's user; it needs no account entry, unlike `os.userInfo()`. */
function currentUid(): number {
  return process.getuid?.() ?? -1;
}

/** Name of the process's user, with a stable fallback when the account entry is missing. */
function currentUserName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USERNAME || process.env.USER || "unknown";
  }
}
