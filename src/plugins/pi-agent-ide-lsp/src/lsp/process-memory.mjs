// @ts-check
// Memory figures the shared server host acts on: what a language server and its children hold,
// and how much memory the machine can still give out. Plain JavaScript so the host can run
// outside Pi's TypeScript loader.
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";

/**
 * One process of the table a tree is summed from.
 * @typedef {object} ProcessRow
 * @property {number} pid
 * @property {number} parent
 * @property {number} rssBytes
 */

/**
 * Resident memory of a process and everything it started, such as rust-analyzer's procedural macro
 * server. Undefined when the platform gives no figure.
 * @param {number} pid
 * @returns {Promise<number | undefined>}
 */
export async function processTreeRss(pid) {
  try {
    if (process.platform === "linux") return sumTree(await linuxProcesses(), pid);
    if (process.platform === "win32") return await windowsRss(pid);
    return sumTree(parsePsTable(await run("ps", ["-A", "-o", "pid=,ppid=,rss="])), pid);
  } catch {
    return undefined;
  }
}

/** The shared Windows sample is fresh for three writer intervals. */
const WINDOWS_SAMPLE_MAX_AGE_MS = 15_000;
const WINDOWS_MEMORY_FILE = "/var/lib/pi-windows-memory/windows-memory.json";

/**
 * Memory that programs can still allocate without swapping. On WSL, either the Linux or the
 * Windows reading can be the limiting one. Missing readings do not hide known readings.
 * @returns {Promise<number | undefined>}
 */
export async function availableMemoryBytes() {
  if (process.platform === "win32") return os.freemem();
  if (process.platform !== "linux") return undefined;

  const linux = await readFile("/proc/meminfo", "utf8")
    .then(parseMeminfoAvailable)
    .catch(() => undefined);
  if (!os.release().toLowerCase().includes("microsoft")) return linux;

  const windows = await readFile(process.env.PI_WINDOWS_MEMORY_FILE || WINDOWS_MEMORY_FILE, "utf8")
    .then((text) => parseWindowsMemorySample(text, Date.now()))
    .catch(() => undefined);
  return combineAvailableMemory(linux, windows);
}

/**
 * @param {string} text Windows writer JSON.
 * @param {number} now Epoch milliseconds.
 * @returns {number | undefined}
 */
export function parseWindowsMemorySample(text, now) {
  try {
    /** @type {unknown} */
    const sample = JSON.parse(text.replace(/^\uFEFF/u, ""));
    if (typeof sample !== "object" || sample === null || Array.isArray(sample)) return undefined;
    const { timestamp_ms: timestamp, available_bytes: available } =
      /** @type {Record<string, unknown>} */ (sample);
    if (
      typeof timestamp !== "number" ||
      !Number.isSafeInteger(timestamp) ||
      typeof available !== "number" ||
      !Number.isSafeInteger(available) ||
      available < 0 ||
      now - timestamp < 0 ||
      now - timestamp > WINDOWS_SAMPLE_MAX_AGE_MS
    )
      return undefined;
    return available;
  } catch {
    return undefined;
  }
}

/**
 * @param {number | undefined} linux
 * @param {number | undefined} windows
 * @returns {number | undefined}
 */
export function combineAvailableMemory(linux, windows) {
  if (linux === undefined) return windows;
  if (windows === undefined) return linux;
  return Math.min(linux, windows);
}

/**
 * @param {string} meminfo Contents of /proc/meminfo.
 * @returns {number | undefined}
 */
export function parseMeminfoAvailable(meminfo) {
  const match = /^MemAvailable:\s+(\d+)\s*kB/mu.exec(meminfo);
  return match?.[1] === undefined ? undefined : Number(match[1]) * 1024;
}

/**
 * @param {string} status Contents of /proc/<pid>/status.
 * @returns {ProcessRow | undefined}
 */
export function parseProcStatus(status) {
  const pid = /^Pid:\s+(\d+)/mu.exec(status)?.[1];
  const parent = /^PPid:\s+(\d+)/mu.exec(status)?.[1];
  // Kernel threads have no VmRSS line.
  const rss = /^VmRSS:\s+(\d+)\s*kB/mu.exec(status)?.[1];
  return pid === undefined || parent === undefined
    ? undefined
    : { pid: Number(pid), parent: Number(parent), rssBytes: Number(rss ?? 0) * 1024 };
}

/**
 * @param {string} table Output of `ps -A -o pid=,ppid=,rss=`; rss is in kilobytes.
 * @returns {ProcessRow[]}
 */
export function parsePsTable(table) {
  /** @type {ProcessRow[]} */
  const rows = [];
  for (const line of table.split("\n")) {
    const [pid, parent, rss] = line.trim().split(/\s+/u).map(Number);
    if (
      pid !== undefined &&
      parent !== undefined &&
      rss !== undefined &&
      !Number.isNaN(pid + parent + rss)
    )
      rows.push({ pid, parent, rssBytes: rss * 1024 });
  }
  return rows;
}

/**
 * Sum a process and its descendants; undefined when the process is not in the table.
 * @param {readonly ProcessRow[]} rows
 * @param {number} root
 * @returns {number | undefined}
 */
export function sumTree(rows, root) {
  /** @type {Map<number, ProcessRow[]>} */
  const children = new Map();
  /** @type {ProcessRow | undefined} */
  let top;
  for (const row of rows) {
    if (row.pid === root) top = row;
    children.set(row.parent, [...(children.get(row.parent) ?? []), row]);
  }
  if (top === undefined) return undefined;
  let total = 0;
  const seen = new Set([root]);
  const pending = [top];
  for (let row = pending.pop(); row !== undefined; row = pending.pop()) {
    total += row.rssBytes;
    for (const child of children.get(row.pid) ?? [])
      if (!seen.has(child.pid)) {
        seen.add(child.pid);
        pending.push(child);
      }
  }
  return total;
}

/** @returns {Promise<ProcessRow[]>} */
async function linuxProcesses() {
  const names = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name));
  const rows = await Promise.all(
    names.map(async (name) => {
      try {
        return parseProcStatus(await readFile(`/proc/${name}/status`, "utf8"));
      } catch {
        // The process ended while the table was read.
        return undefined;
      }
    }),
  );
  return rows.filter((row) => row !== undefined);
}

/**
 * Windows has no cheap process tree query, so this reports the server process alone.
 * @param {number} pid
 * @returns {Promise<number | undefined>}
 */
async function windowsRss(pid) {
  const output = await run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]);
  // "image.exe","1234","Console","1","123,456 K": the memory column's separators depend on the locale.
  const memory = /"([^"]*)"\s*$/u.exec(output.trim())?.[1];
  const kilobytes = Number((memory ?? "").replaceAll(/\D/gu, ""));
  return kilobytes > 0 ? kilobytes * 1024 : undefined;
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @returns {Promise<string>}
 */
function run(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 5000, windowsHide: true }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
}
