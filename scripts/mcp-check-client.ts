import type { ChildProcessByStdio } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

interface Message {
  readonly id?: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface Answer {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly message: string };
}

interface CallResult {
  readonly content: readonly { readonly text: string }[];
  readonly isError?: boolean;
}

export interface McpCheckClient {
  /** The names of the tools. */
  tools(): Promise<readonly string[]>;
  /** Runs a script and gives its text. Throws when it failed. */
  run(code: string, meta?: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

/** A small MCP client that needs only Node.js. */
export async function connectServer(
  server: ChildProcessByStdio<Writable, Readable, null>,
): Promise<McpCheckClient> {
  const ended = new Promise((resolve) => server.once("close", resolve));
  const waiting = new Map<number | undefined, (answer: Answer) => void>();
  createInterface({ input: server.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Answer;
    waiting.get(message.id)?.(message);
  });
  let lastId = 0;
  const send = (message: Message) =>
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = async (method: string, params: Message["params"]): Promise<unknown> => {
    const id = ++lastId;
    const answer = new Promise<Answer>((resolve) => waiting.set(id, resolve));
    send({ id, method, params });
    const { result, error } = await answer;
    if (error !== undefined) throw new Error(`${method}: ${error.message}`);
    return result;
  };

  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "check", version: "1" },
  });
  send({ method: "notifications/initialized" });
  return {
    async tools() {
      const { tools } = (await request("tools/list", {})) as {
        readonly tools: readonly { readonly name: string }[];
      };
      return tools.map(({ name }) => name);
    },
    async run(code, meta) {
      const params = { name: "codemode", arguments: { code }, _meta: meta };
      const { content, isError } = (await request("tools/call", params)) as CallResult;
      const text = content.map((item) => item.text).join("\n");
      if (isError === true) throw new Error(text);
      return text;
    },
    async close() {
      server.stdin.end();
      await ended;
    },
  };
}

/** A command for the background. It prints 42 and ends as soon as the folder has the file `go`. */
export function waitingCommand(folder: string): string {
  // The command ends only after the script, also on a machine where a shell starts slowly.
  writeFileSync(
    path.join(folder, "wait.cjs"),
    `const { existsSync } = require("node:fs");
const timer = setInterval(() => {
  if (!existsSync("go")) return;
  clearInterval(timer);
  console.log(6 * 7);
}, 100);`,
  );
  const shell = process.platform === "win32" ? "powershell" : "bash";
  return `await ${shell}("node wait.cjs", { background: true });`;
}

/** Waits until another program wrote the file. */
export async function waitForFile(file: string): Promise<void> {
  while (!existsSync(file)) await delay(100);
}

/** Ends the program when the server does not answer. */
export function limitTime(): void {
  setTimeout(() => {
    console.error("The server did not answer in two minutes.");
    process.exit(1);
  }, 120_000).unref();
}

/**
 * The background process ends a few seconds after the server. Windows keeps the folder until then,
 * and this also shows that the process does end.
 */
export async function removeFolder(folder: string): Promise<void> {
  for (let tries = 30; ; tries--) {
    try {
      rmSync(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      if (tries === 0) throw error;
      await delay(1000);
    }
  }
}
