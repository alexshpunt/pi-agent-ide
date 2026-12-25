import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import type { Readable } from "node:stream";
import type { OverflowOutlineRequest } from "./overflow-outline.ts";

const require = createRequire(import.meta.url);

// A separate process, rather than a worker thread, returns the parser's WASM pages to the OS.
// The entry is resolved through package exports so it works in both source and bundled installs.
const CHILD_SCRIPT = String.raw`
const { createJiti } = require(process.argv[1]);
(async () => {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const module = await createJiti(process.argv[2]).import(process.argv[2]);
  const result = await module.buildOverflowOutline(JSON.parse(input));
  const response = require('node:fs').createWriteStream(null, { fd: 3 });
  await new Promise((resolve, reject) => {
    response.on('error', reject);
    response.end(JSON.stringify({ result: result ?? null }), resolve);
  });
})().catch(error => { console.error(error); process.exitCode = 1; });
`;

/** Build a large automatic overview without retaining the parser's high-water mark in Pi. */
export async function buildIsolatedOverflowOutline(
  request: OverflowOutlineRequest,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const entry = require.resolve("pi-agent-ide-ast/api/overflow-outline");
  const jiti = require.resolve("jiti");
  const child = spawn(process.execPath, ["-e", CHILD_SCRIPT, jiti, entry], {
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    signal,
    windowsHide: true,
  });
  // JSON can encode a single control character as a six-byte escape.
  const maximumOutput = request.budget.maxBytes * 6 + 65536;
  return await new Promise((resolve, reject) => {
    let output = "";
    let stdout = "";
    let errors = "";
    let failure: Error | undefined;
    const response = child.stdio[3] as Readable;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    response.setEncoding("utf8");
    response.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > maximumOutput) {
        failure = new Error("AST overview subprocess exceeded its output limit");
        child.kill();
      }
    });
    child.stdout.on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-8192);
    });
    response.on("error", (error) => {
      failure ??= error;
    });
    child.stderr.on("data", (chunk: string) => {
      errors = (errors + chunk).slice(-8192);
    });
    child.stdin.on("error", (error) => {
      failure ??= error;
    });
    child.on("error", (error) => {
      failure ??= error;
    });
    child.on("close", (code) => {
      if (failure !== undefined) return reject(failure);
      if (code !== 0)
        return reject(new Error(`AST overview subprocess failed (${code}): ${errors}\n${stdout}`));
      try {
        const response: unknown = JSON.parse(output);
        if (typeof response !== "object" || response === null || !("result" in response))
          throw new Error("Invalid AST overview subprocess result");
        const result = response.result;
        if (result !== null && typeof result !== "string")
          throw new Error("Invalid AST overview text");
        resolve(result ?? undefined);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}
