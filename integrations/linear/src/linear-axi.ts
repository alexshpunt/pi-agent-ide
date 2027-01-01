import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Type } from "typebox";
import { Value } from "typebox/value";

import type { SourceContext } from "pi-agent-ide/api/source";

export interface LinearAxiContext extends SourceContext {
  /** Who asks. `linear-axi` counts the requests of each one. */
  readonly usageSource?: string;
}

/** `linear-axi` ended with an error. */
export class LinearAxiError extends Error {
  /** Such as `NOT_FOUND` or `LINEAR_RATE_LIMITED`. */
  readonly code: string | undefined;
  /** Whether Linear changed something, if `linear-axi` said it: `applied`, `not-applied` or `unknown`. */
  readonly effect: string | undefined;

  constructor(message: string, code?: string, effect?: string) {
    super(message);
    this.name = "LinearAxiError";
    this.code = code;
    this.effect = effect;
  }
}

const answerSchema = Type.Object({
  graphql: Type.Object({
    ok: Type.Boolean(),
    data: Type.Optional(Type.Unknown()),
    error: Type.Optional(Type.String()),
    errors: Type.Optional(Type.Array(Type.Object({ message: Type.String() }))),
    rateLimit: Type.Optional(Type.Object({ resetAt: Type.Optional(Type.Number()) })),
  }),
});

const MAX_OUTPUT = 256 * 1024 * 1024;

/** Circus brings `linear-axi` only as a command of `circus`. */
const COMMANDS = [["linear-axi"], ["circus", "linear"]] as const;

/** Runs `linear-axi` and returns its output. */
export function runLinearAxi(
  args: readonly string[],
  context: LinearAxiContext,
  [command, ...others]: readonly (typeof COMMANDS)[number][] = COMMANDS,
): Promise<string> {
  if (command === undefined)
    return Promise.reject(
      new LinearAxiError(
        "The program linear-axi is missing. Install it from https://github.com/alexshpunt/linear-axi.",
        "LINEAR_AXI_NOT_FOUND",
      ),
    );
  const { cwd, signal, usageSource = "pi-agent-ide" } = context;
  const [program, ...words] = command;
  return new Promise((resolve, reject) => {
    execFile(
      program,
      [...words, ...args],
      {
        cwd,
        env: { ...process.env, LINEAR_USAGE_SOURCE: usageSource },
        maxBuffer: MAX_OUTPUT,
        windowsHide: true,
        ...(signal !== undefined && { signal }),
      },
      (error, stdout, stderr) => {
        if (error === null) resolve(stdout);
        else if (error.name === "AbortError") reject(error);
        else if (error.code === "ENOENT") resolve(runLinearAxi(args, context, others));
        else {
          const { error: message, code, effect } = toonFields(stdout);
          // Some errors are only a code. The help below it then says what the code means.
          const help = /^help\[\d+\]:\n {2}(.+)$/mu.exec(stdout)?.[1];
          reject(
            message?.startsWith("LINEAR_")
              ? new LinearAxiError(help ?? message, message, effect)
              : new LinearAxiError(message ?? (stderr.trim() || error.message), code, effect),
          );
        }
      },
    );
  });
}

/** Gives a program a text as a file that only this user can read. */
export async function withTextFile<T>(text: string, use: (file: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(path.join(tmpdir(), "pi-linear-"));
  try {
    const file = path.join(folder, "text");
    await writeFile(file, text, { mode: 0o600 });
    return await use(file);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Sends a query to the workspace of the account that `linear-axi` uses, or to this one. */
export async function queryLinear<T>(
  parse: (data: unknown) => T,
  query: string,
  variables: Readonly<Record<string, unknown>>,
  context: LinearAxiContext,
  workspace?: string,
): Promise<T> {
  const scope = workspace === undefined ? [] : ["--workspace", workspace];
  const output = await withTextFile(JSON.stringify({ query, variables }), (file) =>
    runLinearAxi(["api", "graphql", ...scope, "--input-file", file], context),
  );
  const { graphql } = Value.Parse(answerSchema, JSON.parse(output));
  if (graphql.ok) return parse(graphql.data);
  const reasons = (graphql.errors ?? []).map(({ message }) => message);
  const resetAt = graphql.rateLimit?.resetAt;
  if (graphql.error === "LINEAR_RATE_LIMITED" && resetAt !== undefined)
    reasons.push(`The limit ends at ${new Date(resetAt).toISOString()}`);
  throw new LinearAxiError(
    reasons.join(". ") || (graphql.error ?? "Linear gave no answer"),
    reasons.some((reason) => reason.startsWith("Entity not found")) ? "NOT_FOUND" : graphql.error,
  );
}

/** The fields of one block of the TOON output, or the fields without a block. */
export function toonFields(output: string, block?: string): Record<string, string | undefined> {
  const lines = output.split("\n");
  const start = block === undefined ? 0 : lines.indexOf(`${block}:`) + 1;
  const field = block === undefined ? /^(\w+): (.*)$/u : /^ {2}(\w+): (.*)$/u;
  const fields: Record<string, string | undefined> = {};
  for (const line of lines.slice(start)) {
    if (block !== undefined && !line.startsWith("  ")) break;
    const [, name, value] = field.exec(line) ?? [];
    if (name !== undefined && value !== undefined)
      fields[name] = value.startsWith('"') ? Value.Parse(Type.String(), JSON.parse(value)) : value;
  }
  return fields;
}
