import { readFile } from "node:fs/promises";
import path from "node:path";
import type { RunResult } from "./results.ts";

const usage = `Usage: node benchmarks/lsp-memory/report.ts <result-dir> [<result-dir> ...]

Prints a Markdown table of the runs (each directory holds the result.json of one cli.ts run). The
first directory is the reference: the table says whether every other run gave the same answers.`;

const directories = process.argv.slice(2);
if (directories.length === 0 || directories.includes("--help")) {
  console.log(usage);
  process.exit(directories.length === 0 ? 2 : 0);
}

const runs = await Promise.all(
  directories.map(
    async (directory) =>
      JSON.parse(await readFile(path.join(directory, "result.json"), "utf8")) as RunResult,
  ),
);

type Answers = { queries: Record<string, unknown>; diagnostics: Record<string, unknown> };

/** Names the questions whose answers differ between two answer sets. */
function difference(reference: Answers, other: Answers): string[] {
  const names: string[] = [];
  for (const section of ["queries", "diagnostics"] as const)
    for (const name of new Set([
      ...Object.keys(reference[section]),
      ...Object.keys(other[section]),
    ])) {
      const a = JSON.stringify(reference[section][name]);
      const b = JSON.stringify(other[section][name]);
      if (a !== b)
        names.push(
          `${name}: ${summarize(reference[section][name])} -> ${summarize(other[section][name])}`,
        );
    }
  return names;
}

function summarize(value: unknown): string {
  const answer = value as
    | { hits?: unknown[]; diagnostics?: unknown[]; complete?: boolean }
    | undefined;
  if (!answer) return "missing";
  const count = answer.hits?.length ?? answer.diagnostics?.length ?? 0;
  return `${count} ${answer.hits ? "hits" : "diagnostics"}${answer.complete === false ? ", incomplete" : ""}`;
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);
const gib = (mib: number) => (mib / 1024).toFixed(2);
const reference = runs[0]?.worktrees[0]?.answers as Answers | undefined;

const lines = [
  "| Variant | Settings merged | Per-worktree peak / steady RSS (GiB) | Total peak / steady (GiB) | Servers (max) | First symbol search result per worktree (s) | All questions done (s) | Same answers as reference |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |",
];
for (const run of runs) {
  const perWorktree = Object.keys(run.perWorktreePeakMiB)
    .map(
      (name) =>
        `${gib(run.perWorktreePeakMiB[name] ?? 0)} / ${gib(run.perWorktreeSteadyMiB[name] ?? 0)}`,
    )
    .join("; ");
  const first = run.worktrees.map((entry) => seconds(entry.firstResultMs)).join(" / ");
  const total = run.worktrees.map((entry) => seconds(entry.totalMs)).join(" / ");
  const hashes = new Set(run.worktrees.map((entry) => entry.answersHash));
  const same = (() => {
    if (run.failure !== undefined) return `no answers (${run.failure})`;
    if (reference === undefined) return "n/a";
    const differences = run.worktrees.flatMap((entry) =>
      difference(reference, entry.answers as Answers),
    );
    const consistent = hashes.size === 1 ? "" : " (worktrees differ among themselves)";
    return differences.length === 0
      ? `yes${consistent}`
      : `NO: ${[...new Set(differences)].join("; ")}${consistent}`;
  })();
  lines.push(
    `| ${run.variant} | \`${JSON.stringify(run.merge)}\` | ${perWorktree} | ${gib(run.totalPeakMiB)} / ${gib(run.totalSteadyMiB)} | ${run.maxConcurrentServers} | ${first} | ${total} | ${same} |`,
  );
}
console.log(lines.join("\n"));
