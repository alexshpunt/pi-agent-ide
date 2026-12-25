import { realpathSync, statSync } from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";

/** A skill as Pi loaded it: its name and the path of its `SKILL.md` or single-file skill. */
export interface LoadedSkill {
  readonly name: string;
  readonly path: string;
}

/** One line of `reads.jsonl`. */
export interface SkillReadRecord {
  readonly time: string;
  readonly machine: string;
  readonly sessionId?: string;
  readonly sessionFile?: string;
  readonly cwd: string;
  readonly project?: string;
  readonly skill: string;
  /** The file within the skill folder, such as `SKILL.md` or `references/api.md`. */
  readonly file: string;
  /** The absolute path the Read returned. */
  readonly path: string;
  /** A Codemode script or another tool issued the Read. */
  readonly nested: boolean;
  /** The result showed every line of the file; absent for content other than text. */
  readonly complete?: boolean;
}

export interface SkillIndex {
  readonly names: readonly string[];
  /** The skill a file belongs to, or undefined for files outside every skill. */
  match(path: string): { readonly skill: string; readonly file: string } | undefined;
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Index loaded skills by their real folders, so symlinked paths match too. */
export function skillIndex(skills: readonly LoadedSkill[]): SkillIndex {
  const entries = skills
    .map(({ name, path }) => {
      const file = realPath(path);
      return basename(file) === "SKILL.md"
        ? { name, root: dirname(file), folder: true }
        : { name, root: file, folder: false };
    })
    // A skill folder nested in another skill's folder wins over the outer one.
    .sort((a, b) => b.root.length - a.root.length);
  return {
    names: [...new Set(skills.map(({ name }) => name))].sort(),
    match(path) {
      const target = realPath(path);
      for (const { name, root, folder } of entries) {
        if (!folder) {
          if (target === root) return { skill: name, file: basename(target) };
        } else if (target.startsWith(root + sep)) {
          if (isDirectory(target)) return undefined;
          return { skill: name, file: relative(root, target).split(sep).join("/") };
        }
      }
      return undefined;
    },
  };
}

export interface SkillUsageRow {
  readonly skill: string;
  readonly reads: number;
  readonly sessions: number;
  readonly projects: readonly string[];
  readonly lastRead: string;
}

export interface SkillUsageSummary {
  readonly rows: readonly SkillUsageRow[];
  /** Loaded skills with no read in the period. */
  readonly unread: readonly string[];
  /** Lines that are not valid records. */
  readonly skipped: number;
}

function isRecord(value: unknown): value is SkillReadRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.time === "string" &&
    !Number.isNaN(Date.parse(record.time)) &&
    typeof record.skill === "string"
  );
}

/** Aggregate `reads.jsonl` content per skill for reads at or after `since`. */
export function summarizeSkillReads(
  jsonl: string,
  since: Date,
  loaded: readonly string[],
): SkillUsageSummary {
  const bySkill = new Map<
    string,
    { reads: number; sessions: Set<string>; projects: Set<string>; lastRead: string }
  >();
  let skipped = 0;
  for (const line of jsonl.split("\n")) {
    if (line.trim() === "") continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!isRecord(record)) {
      skipped++;
      continue;
    }
    if (Date.parse(record.time) < since.getTime()) continue;
    const row = bySkill.get(record.skill) ?? {
      reads: 0,
      sessions: new Set(),
      projects: new Set(),
      lastRead: record.time,
    };
    row.reads++;
    row.sessions.add(`${record.machine}/${record.sessionId ?? record.sessionFile ?? "unknown"}`);
    if (record.project !== undefined) row.projects.add(record.project);
    if (Date.parse(record.time) > Date.parse(row.lastRead)) row.lastRead = record.time;
    bySkill.set(record.skill, row);
  }
  const rows = [...bySkill]
    .map(([skill, { reads, sessions, projects, lastRead }]) => ({
      skill,
      reads,
      sessions: sessions.size,
      projects: [...projects].sort(),
      lastRead,
    }))
    .sort((a, b) => b.reads - a.reads || a.skill.localeCompare(b.skill));
  return { rows, unread: loaded.filter((name) => !bySkill.has(name)), skipped };
}

function minute(time: string): string {
  return new Date(time).toISOString().slice(0, 16).replace("T", " ");
}

export function formatSkillUsage(
  summary: SkillUsageSummary,
  days: number,
  logPath: string,
): string {
  const { rows, unread, skipped } = summary;
  const lines = [`Skill reads in the last ${days} day${days === 1 ? "" : "s"}`];
  if (rows.length === 0) lines.push("No skill reads recorded.");
  else {
    const width = Math.max(...rows.map(({ skill }) => skill.length), "skill".length);
    lines.push(
      `${"reads".padStart(5)}  ${"sessions".padStart(8)}  ${"last read (UTC)".padEnd(16)}  ${"skill".padEnd(width)}  projects`,
    );
    for (const { skill, reads, sessions, projects, lastRead } of rows) {
      lines.push(
        `${String(reads).padStart(5)}  ${String(sessions).padStart(8)}  ${minute(lastRead)}  ${skill.padEnd(width)}  ${projects.join(", ") || "-"}`,
      );
    }
  }
  lines.push(`Not read (${unread.length}): ${unread.join(", ") || "none"}`);
  if (skipped > 0) lines.push(`Skipped ${skipped} malformed line${skipped === 1 ? "" : "s"}.`);
  lines.push(`Log: ${logPath}`);
  return lines.join("\n");
}
