import { readFile, stat } from "node:fs/promises";
import type { TerminalSessionSnapshot } from "#src/plugins/pi-agent-ide-terminal/src/types.ts";

const MAX_OUTPUT_BYTES = 1024 * 1024;

export type ShellReply =
  | {
      readonly result: {
        readonly output: string;
        readonly exit_code?: number;
        readonly session: string;
      };
    }
  | { readonly failed: string };

/** What `bash` and `powershell` return to a script: complete output, or a reason to throw. */
export async function shellReply(snapshot: TerminalSessionSnapshot): Promise<ShellReply> {
  const { status, error, fullOutputPath, source: session } = snapshot;
  const exitCode = exitCodeOf(snapshot);
  const running = status === "running" || status === "stopping";
  const end = running
    ? `The command still runs in ${session}.`
    : exitCode === undefined
      ? "The exit code is not known."
      : `Exit code: ${exitCode}.`;
  if (!running && exitCode === undefined)
    return {
      failed: `${error ?? `The command was ${status}.`}${
        snapshot.outputEnd === 0 ? "" : `\nOutput before that: ${fullOutputPath}`
      }`,
    };
  if (snapshot.outputLost === true)
    return { failed: `A part of the output was lost. ${end}\nThe rest: ${fullOutputPath}` };
  const output = await outputOf(fullOutputPath, end);
  if (typeof output !== "string") return output;
  return {
    result: {
      output,
      ...(exitCode === undefined ? {} : { exit_code: exitCode }),
      session,
    },
  };
}

/** The complete output, or why it is too large for a script. */
export async function outputOf(
  file: string,
  state: string,
): Promise<string | { readonly failed: string }> {
  const { size } = await stat(file);
  return size <= MAX_OUTPUT_BYTES
    ? await readFile(file, "utf8")
    : {
        failed: `The output has ${(size / MAX_OUTPUT_BYTES).toFixed(1)} MiB, and the limit is 1 MiB. ${state}\nComplete output: ${file}`,
      };
}

/** As shells do, a command that a signal ended has 128 plus the number of the signal. */
export function exitCodeOf({ exitCode, signal }: TerminalSessionSnapshot): number | undefined {
  return signal === undefined ? exitCode : 128 + signal;
}
