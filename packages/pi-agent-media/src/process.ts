import { spawn } from "node:child_process";

import { MediaDecodeError, MediaOutputLimitError, MediaToolMissingError } from "./contract.ts";

const MAX_STDERR_BYTES = 16 * 1024 * 1024;

export interface ToolRunOptions {
  readonly signal: AbortSignal;
  readonly env: NodeJS.ProcessEnv;
  readonly toolLabel: "ffmpeg" | "ffprobe";
  readonly maxStdoutBytes?: number;
  readonly stdoutLimitBytes?: number;
}

export interface ToolRunResult {
  readonly stdout: Uint8Array;
  readonly stderr: string;
  readonly code: number;
}

/** Run one media tool process, killing it on cancellation or when stdout outgrows its limit. */
export function runTool(
  program: string,
  args: readonly string[],
  options: ToolRunOptions,
): Promise<ToolRunResult> {
  options.signal.throwIfAborted();

  return new Promise<ToolRunResult>((resolve, reject) => {
    const child = spawn(program, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env,
      windowsHide: true,
    });
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stderrText = "";
    let pendingError: Error | undefined;
    let settled = false;

    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      options.signal.removeEventListener("abort", onAbort);
      action();
    };

    const kill = (): void => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };

    const onAbort = (): void => {
      kill();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (pendingError !== undefined) return;
      stdoutBytes += chunk.length;
      if (options.maxStdoutBytes !== undefined && stdoutBytes > options.maxStdoutBytes) {
        pendingError = new MediaOutputLimitError(
          options.stdoutLimitBytes ?? options.maxStdoutBytes,
        );
        kill();
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrText += part.toString("utf8");
      stderrBytes += part.length;
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        finish(() => reject(new MediaToolMissingError(options.toolLabel)));
      } else {
        finish(() => reject(error));
      }
    });

    child.on("close", (code, closeSignal) => {
      if (pendingError !== undefined) {
        const error = pendingError;
        finish(() => reject(error));
        return;
      }
      if (options.signal.aborted) {
        const reason: unknown = options.signal.reason;
        finish(() =>
          reject(
            reason instanceof Error
              ? reason
              : new DOMException("The operation was aborted", "AbortError"),
          ),
        );
        return;
      }
      if (code !== 0) {
        const exit = code === null ? `signal ${closeSignal ?? "unknown"}` : `code ${code}`;
        finish(() => reject(toolFailure(options.toolLabel, exit, stderrText)));
        return;
      }
      const stdout = new Uint8Array(stdoutBytes);
      let offset = 0;
      for (const chunk of stdoutChunks) {
        stdout.set(chunk, offset);
        offset += chunk.length;
      }
      finish(() => resolve({ stdout, stderr: stderrText, code: 0 }));
    });
  });
}

/** The error of a media tool that ended with a failure. */
export function toolFailure(toolLabel: string, exit: string, stderr: string): MediaDecodeError {
  return new MediaDecodeError(
    `${toolLabel} exited with ${exit}` +
      (stderr.trim().length > 0 ? `: ${stderrTail(stderr)}` : ""),
  );
}

function stderrTail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= 2000 ? trimmed : `…${trimmed.slice(-2000)}`;
}
