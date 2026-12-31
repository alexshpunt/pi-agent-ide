import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

import { type RunCodexScript, startCodeModeHost } from "./code-mode-host.ts";
import { codexCommand, forgetStarter } from "./real-codex.ts";
import { readModels, withScriptTool } from "./models.ts";
import { withoutNestedCalls } from "./nested-calls.ts";
import { ScriptItems } from "./script-items.ts";

const SERVER_COMMAND = "app-server";
/** Codex takes a script away from the model after this time. Ours end only by themselves or with the turn. */
const YIELD_MS = 24 * 60 * 60_000;
const SETTINGS = [
  `features.code_mode={enabled=true,default_exec_yield_time_ms=${YIELD_MS}}`,
  // Scripts have `bash` and `read` in place of these.
  "features.shell_tool=false",
  "features.view_image=false",
];
const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

export interface CodexOptions {
  /** The client of Codex. */
  readonly input: Readable;
  readonly output: Writable;
  /** What the model reads about scripts. */
  readonly describe: () => Promise<string>;
  readonly run: RunCodexScript;
}

/**
 * Runs Codex with these arguments and gives its exit code. The scripts of its app-server run on our
 * engine. The server has no other tools for files and commands.
 */
export async function runCodex(args: readonly string[], options: CodexOptions): Promise<number> {
  const { input, output, describe, run } = options;
  const codex = codexCommand();
  forgetStarter();
  const [program, ...first] = codex;
  const position = args.indexOf(SERVER_COMMAND);
  if (position === -1) return ended(spawn(program, [...first, ...args], { stdio: "inherit" }));

  const folder = await mkdtemp(path.join(os.tmpdir(), "codemode-codex-"));
  try {
    const catalog = path.join(folder, "models.json");
    const [models, description] = await Promise.all([readModels(codex), describe()]);
    await writeFile(catalog, JSON.stringify(withScriptTool(models, description)), { mode: 0o600 });

    const items = new ScriptItems((message) => output.write(`${JSON.stringify(message)}\n`));
    const host = await startCodeModeHost((script, signal) => {
      const result = run(script, signal);
      void items.show(script, result);
      return result;
    });
    const settings = [`model_catalog_json=${JSON.stringify(catalog)}`, ...SETTINGS];
    const child = spawn(
      program,
      [
        ...first,
        ...args.slice(0, position),
        ...settings.flatMap((setting) => ["-c", setting]),
        SERVER_COMMAND,
        "--code-mode-host",
        host.url,
        ...args.slice(position + 1),
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    // Codex can end before it read all.
    child.stdin.on("error", () => void 0);
    input.pipe(child.stdin);
    const [code] = await Promise.all([
      ended(child),
      passLines(child.stdout, output, (line) => {
        items.heard(line);
        return withoutNestedCalls(line);
      }),
    ]);
    host.close();
    return code;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Waits for the end of Codex. It gets the signals of this program. */
async function ended(child: ChildProcess): Promise<number> {
  const stop = (signal: NodeJS.Signals) => child.kill(signal);
  for (const signal of SIGNALS) process.on(signal, stop);
  try {
    const [code] = (await once(child, "exit")) as [number | null];
    return code ?? 1;
  } finally {
    for (const signal of SIGNALS) process.off(signal, stop);
  }
}

/**
 * Passes on what `change` makes of each line, if anything. A line stays whole, because other messages
 * come between them.
 */
export async function passLines(
  from: Readable,
  to: Writable,
  change: (line: string) => string | undefined,
): Promise<void> {
  let parts: Buffer[] = [];
  for await (const chunk of from as AsyncIterable<Buffer>) {
    const end = chunk.lastIndexOf("\n") + 1;
    if (end === 0) {
      parts.push(chunk);
      continue;
    }
    const lines = Buffer.concat([...parts, chunk.subarray(0, end)]).toString("utf8");
    parts = [chunk.subarray(end)];
    const wanted = lines
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => change(line))
      .filter((line) => line !== undefined);
    if (wanted.length > 0 && !to.write(`${wanted.join("\n")}\n`)) await once(to, "drain");
  }
  const rest = Buffer.concat(parts);
  if (rest.length > 0) to.write(rest);
}
