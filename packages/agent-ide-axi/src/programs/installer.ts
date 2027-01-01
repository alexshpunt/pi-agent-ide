import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { rootCertificates } from "node:tls";

import spawn from "cross-spawn";

import type { LockedFile, LockedProgram, PlatformLock, Program } from "./catalog.ts";

/** The last file of an installation. Its time tells when a session last used the program. */
const COMPLETE = ".complete";
const LOCK = ".lock";
const LOCK_REFRESH_MS = 5_000;
/** A lock without a refresh for this time belongs to a process that died. */
const LOCK_STALE_MS = 60_000;
/** Another version of this package can still use its own programs. */
const UNUSED_MS = 30 * 24 * 60 * 60 * 1000;

/** Where micromamba looks for the certificates of a Linux. */
const SYSTEM_CERTIFICATES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/pki/tls/cacert.pem",
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
  "/etc/ssl/cert.pem",
];

export interface InstallOptions {
  readonly root: string;
  readonly lock: PlatformLock;
  readonly programs: readonly Program[];
  readonly signal?: AbortSignal;
  onProgram?(program: Program, index: number): void;
}

export interface InstallResult {
  readonly installed: readonly Program[];
  readonly failed: readonly { readonly program: Program; readonly reason: string }[];
}

/** The folder of one program. Another version of the program has another folder. */
export function programFolder(root: string, program: Program, locked: LockedProgram): string {
  const version = createHash("sha256").update(JSON.stringify(locked)).digest("hex").slice(0, 12);
  return path.join(root, `${program.id}-${version}`);
}

/** The folder that `PATH` needs for the commands of one program. */
export function commandFolder(folder: string, program: Program, locked: LockedProgram): string {
  // The programs of Conda for Windows find their libraries only in their own folder.
  if (process.platform === "win32" && "packages" in locked)
    return program.id === "python" ? folder : path.join(folder, "Library", "bin");
  return path.join(folder, "commands");
}

/** True for a complete installation. This also marks the program as used. */
export async function isInstalled(folder: string): Promise<boolean> {
  const now = new Date();
  return utimes(path.join(folder, COMPLETE), now, now).then(
    () => true,
    () => false,
  );
}

/**
 * Installs the programs one after another. Undefined when another process installs programs at this
 * moment: its result is also in our `PATH`.
 */
export async function installPrograms(options: InstallOptions): Promise<InstallResult | undefined> {
  const { root, lock, programs, signal } = options;
  await mkdir(root, { recursive: true });
  const release = await acquire(path.join(root, LOCK));
  if (release === undefined) return undefined;
  const downloads = path.join(root, ".downloads");
  const installed: Program[] = [];
  const failed: { program: Program; reason: string }[] = [];
  try {
    for (const [index, program] of programs.entries()) {
      signal?.throwIfAborted();
      const locked = lock.programs[program.id];
      const folder = programFolder(root, program, locked);
      if (await isInstalled(folder)) continue;
      options.onProgram?.(program, index);
      try {
        await rm(folder, { recursive: true, force: true });
        await mkdir(downloads, { recursive: true });
        await ("files" in locked
          ? installFiles(folder, locked.files, signal)
          : installPackages(folder, program, locked.packages, lock.micromamba, downloads, signal));
        await writeFile(path.join(folder, COMPLETE), "");
        installed.push(program);
      } catch (error) {
        await rm(folder, { recursive: true, force: true });
        signal?.throwIfAborted();
        failed.push({ program, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    // After a failure, the next attempt uses the finished downloads again.
    if (failed.length === 0) await rm(downloads, { recursive: true, force: true });
    await removeUnused(root);
    return { installed, failed };
  } finally {
    await release();
  }
}

async function installFiles(
  folder: string,
  files: Readonly<Record<string, LockedFile>>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const commands = path.join(folder, "commands");
  await mkdir(commands, { recursive: true });
  const extension = process.platform === "win32" ? ".exe" : "";
  for (const [command, file] of Object.entries(files))
    await download(file, path.join(commands, command + extension), signal);
}

async function installPackages(
  folder: string,
  program: Program,
  packages: readonly string[],
  micromamba: LockedFile,
  downloads: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const installer = path.join(
    downloads,
    process.platform === "win32" ? "micromamba.exe" : "micromamba",
  );
  if (!(await exists(installer))) await download(micromamba, installer, signal);
  const list = path.join(downloads, `${program.id}.txt`);
  const addresses = packages.map((entry) => `https://conda.anaconda.org/conda-forge/${entry}`);
  await writeFile(list, ["@EXPLICIT", ...addresses, ""].join("\n"));
  await run(
    installer,
    [
      ...["create", "--prefix", folder, "--file", list, "--yes", "--no-rc", "--no-env"],
      // With `--quiet`, a failure would have no reason.
      ...["--log-level", "critical"],
      ...(await certificateOptions(downloads)),
    ],
    { ...process.env, MAMBA_ROOT_PREFIX: path.join(downloads, "conda") },
    signal,
  );
  if (process.platform === "win32") return;
  // Only the named commands get into `PATH`, not the hundred helpers that come with them.
  await mkdir(path.join(folder, "commands"));
  for (const command of [...program.commands, ...(program.aliases ?? [])]) {
    await access(path.join(folder, "bin", command));
    await symlink(path.join(folder, "bin", command), path.join(folder, "commands", command));
  }
}

/** A small container has no certificates, and micromamba then refuses each download. */
async function certificateOptions(downloads: string): Promise<readonly string[]> {
  if (process.platform !== "linux") return [];
  for (const file of SYSTEM_CERTIFICATES) if (await exists(file)) return [];
  const file = path.join(downloads, "certificates.pem");
  await writeFile(file, rootCertificates.join("\n"));
  return ["--ssl-verify", file];
}

/** The file gets its name only after its checksum is correct. */
async function download(
  file: LockedFile,
  target: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const response = await fetch(file.url, { signal });
  if (!response.ok || response.body === null)
    throw new Error(`${file.url} answered with HTTP ${response.status}`);
  const partial = `${target}.partial`;
  await pipeline(response.body, createWriteStream(partial), { signal });
  const hash = createHash("sha256");
  await pipeline(createReadStream(partial), hash, { signal });
  if (hash.digest("hex") !== file.sha256) {
    await rm(partial, { force: true });
    throw new Error(`The checksum of ${file.url} is wrong`);
  }
  await chmod(partial, 0o755);
  await rename(partial, target);
}

function run(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      env,
      signal,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let output = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-2_000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(output.trim() || `${path.basename(command)} exited with ${code}`));
    });
  });
}

/** Undefined when a living process holds the lock. */
async function acquire(lock: string): Promise<(() => Promise<void>) | undefined> {
  if (!(await create(lock))) {
    const changed = await stat(lock).then(
      ({ mtimeMs }) => mtimeMs,
      () => 0,
    );
    if (Date.now() - changed < LOCK_STALE_MS) return undefined;
    await rm(lock, { recursive: true, force: true });
    if (!(await create(lock))) return undefined;
  }
  const refresh = setInterval(() => {
    const now = new Date();
    utimes(lock, now, now).catch(() => {});
  }, LOCK_REFRESH_MS);
  refresh.unref();
  return async () => {
    clearInterval(refresh);
    await rm(lock, { recursive: true, force: true });
  };
}

async function create(lock: string): Promise<boolean> {
  try {
    await mkdir(lock);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

async function removeUnused(root: string): Promise<void> {
  for (const name of await readdir(root)) {
    const used = await stat(path.join(root, name, COMPLETE)).then(
      ({ mtimeMs }) => mtimeMs,
      () => undefined,
    );
    if (used !== undefined && Date.now() - used > UNUSED_MS)
      await rm(path.join(root, name), { recursive: true, force: true });
  }
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}
