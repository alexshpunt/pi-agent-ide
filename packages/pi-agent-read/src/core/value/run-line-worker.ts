import { Worker } from "node:worker_threads";

import type { LineWorkerInput, LineWorkerMessage } from "./line-worker.ts";
import { lineWorkerSource } from "./line-worker-source.build-time.ts";

const CHUNK_BYTES = 4 * 1024 * 1024;

/** The original bytes of a file, on this or another machine. */
export interface FileBytes {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/**
 * Runs `filter` and `map` of a script over the lines of a file, without moving the file into the
 * sandbox. A worker thread keeps Pi responsive and can be stopped at an endless loop.
 */
export async function runLineWorker(
  file: FileBytes,
  input: LineWorkerInput,
  signal: AbortSignal | undefined,
): Promise<Exclude<LineWorkerMessage, { next: true }>> {
  signal?.throwIfAborted();
  const worker = new Worker(
    // The promise of an async function can fail before the worker refuses the function.
    `process.on("unhandledRejection", () => {});
const threads = require("node:worker_threads");
(${lineWorkerSource})(threads.parentPort, require("node:vm"), threads.workerData);`,
    { eval: true, workerData: input, env: {}, execArgv: [] },
  );
  let stop: (() => void) | undefined;
  try {
    return await new Promise((resolve, reject) => {
      stop = () => reject(signal?.reason);
      signal?.addEventListener("abort", stop, { once: true });
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("The search through the lines stopped.")));
      let offset = 0;
      const feed = async (): Promise<void> => {
        const bytes =
          offset < file.size
            ? await file.read(offset, Math.min(CHUNK_BYTES, file.size - offset))
            : undefined;
        offset += bytes?.length ?? 0;
        // A file that shrank meanwhile has no more bytes.
        worker.postMessage(bytes === undefined || bytes.length === 0 ? null : bytes, []);
      };
      worker.on("message", (message: LineWorkerMessage) => {
        if ("next" in message) feed().catch(reject);
        else resolve(message);
      });
    });
  } finally {
    if (stop !== undefined) signal?.removeEventListener("abort", stop);
    await worker.terminate();
  }
}
