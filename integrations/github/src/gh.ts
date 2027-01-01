import { execFile } from "node:child_process";

import { Type } from "typebox";
import { Value } from "typebox/value";

import type { SourceContext } from "pi-agent-ide/api/source";

export interface GhRequest {
  readonly args: readonly string[];
  /** Goes to the standard input of `gh`. */
  readonly input?: string;
}

/** Runs `gh` and returns its output. */
export type RunGh = (request: GhRequest, context: SourceContext) => Promise<string>;

/** `gh` ended with an error. `status` is the HTTP status, if the request reached GitHub. */
export class GhError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "GhError";
    this.status = status;
  }
}

const refusalSchema = Type.Object({
  errors: Type.Array(Type.Object({ message: Type.String() })),
});

const MAX_OUTPUT = 256 * 1024 * 1024;

export const runGh: RunGh = ({ args, input }, { cwd, signal }) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "gh",
      [...args],
      {
        cwd,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
        maxBuffer: MAX_OUTPUT,
        windowsHide: true,
        ...(signal !== undefined && { signal }),
      },
      (error, stdout, stderr) => {
        if (error === null) resolve(stdout);
        else if (error.name === "AbortError") reject(error);
        else if (error.code === "ENOENT")
          reject(
            new GhError("github: needs the program gh. Install it from https://cli.github.com."),
          );
        else {
          const message = [
            stderr.trim().replace(/^gh: /u, "") || error.message,
            ...detailsOf(stdout),
          ].join(". ");
          const status = /\(HTTP (\d{3})\)/u.exec(message)?.[1];
          reject(new GhError(message, status === undefined ? undefined : Number(status)));
        }
      },
    );
    // `gh` can end before it reads its input. Its own error then says why.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

/** The reasons that GitHub gives in its answer. `gh` prints only some of them as its error. */
function detailsOf(answer: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(answer);
  } catch {
    return [];
  }
  return Value.Check(refusalSchema, value) ? value.errors.map(({ message }) => message) : [];
}
