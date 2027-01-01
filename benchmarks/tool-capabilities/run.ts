import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import { tasks, type Task } from "./tasks.ts";

const root = path.dirname(path.dirname(import.meta.dirname));
const TIMEOUT_MS = 5 * 60_000;
const EXAMPLE =
  "Usage: pnpm validate:tools:models --model anthropic/claude-haiku-5-5:medium [--task edit,log] [--keep]";

interface AssistantMessage {
  readonly role: string;
  readonly isError?: boolean;
  readonly usage?: { readonly output?: number; readonly cost?: { readonly total?: number } };
  readonly content?: readonly { readonly type: string }[];
}

/** A check that cannot read a file is a task that is not solved. */
export function solvedIn(solved: Task["solved"], readBytes: (file: string) => Uint8Array): boolean {
  try {
    return solved((file) => Buffer.from(readBytes(file)).toString("utf8"), readBytes);
  } catch {
    return false;
  }
}

async function run(model: string, name: string, task: Task, keep: boolean): Promise<boolean> {
  const [id = "", thinking = "low"] = model.split(":");
  const base = mkdtempSync(path.join(os.tmpdir(), "tool-task-"));
  const work = path.join(base, "work");
  const sessions = path.join(base, "sessions");
  mkdirSync(sessions);
  for (const [file, text] of Object.entries(task.files)) {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), text);
  }
  const start = performance.now();
  const pi = promisify(execFile)(
    path.join(root, "node_modules/.bin/pi"),
    [
      ...["--model", id, "--thinking", thinking, "--session-dir", sessions],
      ...["--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates"],
      ...["--extension", path.join(root, "src/pi-agent-ide.ts"), "--print", task.prompt],
    ],
    { cwd: work, timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
  );
  pi.child.stdin?.end();
  const problem = await pi.then(
    () => "",
    (error: unknown) => (error instanceof Error ? error.message.slice(-300) : String(error)),
  );
  const solved = solvedIn(task.solved, (file) => readFileSync(path.join(work, file)));
  const messages = readdirSync(sessions, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".jsonl"))
    .flatMap((file) => readFileSync(path.join(sessions, file), "utf8").trim().split("\n"))
    .flatMap((line) => (JSON.parse(line) as { message?: AssistantMessage }).message ?? []);
  const calls = messages.flatMap(({ content = [], role }) =>
    role === "assistant" ? content.filter(({ type }) => type === "toolCall") : [],
  ).length;
  const failed = messages.filter(({ role, isError }) => role === "toolResult" && isError).length;
  const output = messages.reduce((sum, { usage }) => sum + (usage?.output ?? 0), 0);
  const cost = messages.reduce((sum, { usage }) => sum + (usage?.cost?.total ?? 0), 0);
  const seconds = Math.round((performance.now() - start) / 1000);
  console.log(
    `${solved ? "ok  " : "MISS"} ${model} ${name}: ${calls} calls, ${failed} failed, ${output} output tokens, $${cost.toFixed(4)}, ${seconds} s${problem && ` (${problem})`}${keep ? ` ${base}` : ""}`,
  );
  if (!keep) rmSync(base, { recursive: true, force: true });
  return solved;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      model: { type: "string", multiple: true, default: [] },
      task: { type: "string", default: Object.keys(tasks).join(",") },
      keep: { type: "boolean", default: false },
    },
  });
  const chosen = values.task.split(",").map((name) => {
    const task = tasks[name];
    if (task === undefined)
      throw new Error(`No task ${name}. Tasks: ${Object.keys(tasks).join(", ")}`);
    return { name, task };
  });
  if (values.model.length === 0)
    throw new Error(`${EXAMPLE}\nTasks: ${Object.keys(tasks).join(", ")}`);
  const results = await Promise.all(
    values.model.map(async (model) => {
      const solved: boolean[] = [];
      for (const { name, task } of chosen) solved.push(await run(model, name, task, values.keep));
      return solved;
    }),
  );
  const all = results.flat();
  console.log(`${all.filter(Boolean).length} of ${all.length} solved`);
  if (all.includes(false)) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
