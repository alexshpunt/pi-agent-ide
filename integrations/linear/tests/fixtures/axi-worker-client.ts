/**
 * A stand-in for one Pi process: runs one command through the shared worker client and prints
 * the outcome as a JSON line. Start it with `node`; the request comes as JSON in argv[2].
 */
import { runAxiWorker } from "../../src/axi-worker.ts";

interface Request {
  readonly executable: string;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly abortAfterMs?: number;
}

const request = JSON.parse(process.argv[2] ?? "{}") as Request;
const controller = new AbortController();
if (request.abortAfterMs !== undefined)
  setTimeout(() => controller.abort(new Error("stopped by user")), request.abortAfterMs);
try {
  const output = await runAxiWorker(request.executable, request.cwd, request.args, request.env, {
    signal: controller.signal,
    timeoutMs: request.timeoutMs ?? 20_000,
    maxBytes: request.maxBytes ?? 2 * 1024 * 1024,
  });
  console.log(JSON.stringify({ ok: true, output: output ?? null }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, message: String(error) }));
}
// The shared worker outlives this process; the connection to it must not keep it running.
process.exit(0);
