import { readdir, readFile, readlink } from "node:fs/promises";

/** One process seen in /proc. */
export interface ProcessInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly comm: string;
  readonly args: string;
  readonly cwd: string;
  readonly rssBytes: number;
}

const pageSize = 4096;

/** Reads every process in /proc. Processes that exit while being read are skipped. */
export async function listProcesses(): Promise<ProcessInfo[]> {
  const entries = await readdir("/proc");
  const processes = await Promise.all(
    entries.filter((entry) => /^\d+$/u.test(entry)).map((entry) => readProcess(Number(entry))),
  );
  return processes.filter((info): info is ProcessInfo => info !== undefined);
}

async function readProcess(pid: number): Promise<ProcessInfo | undefined> {
  try {
    const [stat, cmdline, cwd] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readFile(`/proc/${pid}/cmdline`, "utf8"),
      readlink(`/proc/${pid}/cwd`).catch(() => ""),
    ]);
    const close = stat.lastIndexOf(")");
    const fields = stat.slice(close + 2).split(" ");
    return {
      pid,
      // Fields after the command start at index 3 of proc(5): state is fields[0].
      ppid: Number(fields[1]),
      comm: stat.slice(stat.indexOf("(") + 1, close),
      args: cmdline.split("\0").join(" ").trim(),
      cwd,
      rssBytes: Number(fields[21]) * pageSize,
    };
  } catch {
    return undefined;
  }
}

/** Every pid below `root`, including `root`. */
export function descendants(processes: readonly ProcessInfo[], root: number): Set<number> {
  const children = new Map<number, number[]>();
  for (const info of processes)
    children.set(info.ppid, [...(children.get(info.ppid) ?? []), info.pid]);
  const result = new Set<number>();
  for (const queue = [root]; queue.length > 0;) {
    const pid = queue.pop();
    if (pid === undefined || result.has(pid)) continue;
    result.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return result;
}

/** Bytes of memory the kernel can give to a program without swapping. */
export async function memAvailableBytes(): Promise<number> {
  const meminfo = await readFile("/proc/meminfo", "utf8");
  return Number(/^MemAvailable:\s+(\d+)/mu.exec(meminfo)?.[1] ?? 0) * 1024;
}
