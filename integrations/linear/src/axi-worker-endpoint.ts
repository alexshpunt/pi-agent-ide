import { createHash, randomBytes } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

/**
 * Where the machine's shared `linear-axi` worker listens, and how that place stays private to
 * the user. Every Pi derives the same endpoint from the backend script and its build version,
 * so Pis share a worker of one version and never reach one of another.
 *
 * - Linux and macOS: a Unix socket in a directory only the user can enter (mode 0700, owned by
 *   the user, not a link): `$XDG_RUNTIME_DIR/pi-agent-ide`, or a per-user directory under the
 *   temporary directory when there is none.
 * - Windows: a named pipe whose name is derived from a secret kept in the user's profile, so
 *   only that user's processes can compute it, on top of the pipe's own access rules.
 *
 * `undefined` means no safe endpoint exists; the caller runs the command in its own process.
 */

const SOCKET_PATH_LIMIT = 100;
const SECRET_FILE = "linear-axi-pipe.secret";

export interface EndpointEnvironment {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly uid: number | undefined;
}

function hash(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

/** Create the directory when missing and accept it only when no one else can use it. */
async function privateDirectory(directory: string, uid: number | undefined): Promise<boolean> {
  try {
    await mkdir(path.dirname(directory), { recursive: true });
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    return uid === undefined || (info.uid === uid && (info.mode & 0o077) === 0);
  } catch {
    return false;
  }
}

/** The user's secret, created once; concurrent first users agree on the same value. */
async function pipeSecret(directory: string): Promise<string | undefined> {
  const file = path.join(directory, SECRET_FILE);
  const read = async () => (await readFile(file, "utf8")).trim();
  try {
    const secret = await read();
    if (secret) return secret;
  } catch {
    /* Created below. */
  }
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(temporary, randomBytes(32).toString("hex"), { mode: 0o600 });
    // Publishing by link is atomic: a reader sees the whole secret or none.
    await link(temporary, file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    return (await read()) || undefined;
  } catch {
    return undefined;
  } finally {
    await rm(temporary, { force: true });
  }
}

function currentEnvironment(): EndpointEnvironment {
  return { platform: process.platform, env: process.env, uid: process.getuid?.() };
}

/** The directory only this user can use, for what a worker must not take from anyone else. */
export async function workerDirectory(
  context: EndpointEnvironment = currentEnvironment(),
): Promise<string | undefined> {
  if (context.platform === "win32") {
    const directory = path.join(context.env.LOCALAPPDATA ?? homedir(), "pi-agent-ide");
    return (await privateDirectory(directory, undefined)) ? directory : undefined;
  }
  const runtime = context.env.XDG_RUNTIME_DIR;
  const directory =
    runtime && path.isAbsolute(runtime)
      ? path.join(runtime, "pi-agent-ide")
      : path.join(tmpdir(), `pi-agent-ide-${context.uid ?? "user"}`);
  return (await privateDirectory(directory, context.uid)) ? directory : undefined;
}

export async function workerEndpoint(
  script: { readonly path: string; readonly version: string },
  context: EndpointEnvironment = currentEnvironment(),
): Promise<string | undefined> {
  const key = hash(script.path, script.version).slice(0, 24);
  const directory = await workerDirectory(context);
  if (!directory) return undefined;
  if (context.platform === "win32") {
    const secret = await pipeSecret(directory);
    return secret
      ? `\\\\.\\pipe\\pi-agent-ide-linear-axi-${hash(secret, key).slice(0, 32)}`
      : undefined;
  }
  const endpoint = path.join(directory, `linear-axi-${key}.sock`);
  // A Unix socket path has a short fixed limit.
  return endpoint.length < SOCKET_PATH_LIMIT ? endpoint : undefined;
}
