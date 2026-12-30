import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { chatSockets, signalChatProcesses, sourceProgram } from "#tests/codemode/chat-processes.ts";

const PROGRAM = sourceProgram(import.meta.resolve("#src/program/main.ts"));
/** The smallest PNG picture. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PICTURE = `image({ type: "image", mimeType: "image/png", data: "${PNG}" })`;

// Each new process loads the modules from their TypeScript source.
vi.setConfig({ testTimeout: 40_000 });

let directory: string;
let environment: Record<string, string>;
const servers: Client[] = [];

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "axi-program-"));
  const { HC_TERMINAL_ID: _terminal, ...inherited } = process.env;
  environment = {
    ...(inherited as Record<string, string>),
    TMPDIR: directory,
    // The programs of all tests use the same compiled code.
    NODE_COMPILE_CACHE: path.join(os.tmpdir(), "node-compile-cache"),
  };
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await signalChatProcesses(directory, "TERM");
  await vi.waitUntil(async () => (await chatSockets(directory)).length === 0, { timeout: 10_000 });
  await rm(directory, { recursive: true, force: true });
});

async function command(args: readonly string[], input = "") {
  const child = spawn(process.execPath, [...PROGRAM, ...args], {
    cwd: directory,
    env: environment,
  });
  child.stdin.end(input);
  const ended = new Promise<number | null>((resolve) => child.once("close", resolve));
  const [output, errors] = await Promise.all([text(child.stdout), text(child.stderr)]);
  return { code: await ended, output, errors };
}

async function connect(): Promise<Client> {
  const client = new Client({ name: "test", version: "1" });
  servers.push(client);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [...PROGRAM, "mcp"],
      env: environment,
      cwd: directory,
    }),
  );
  return client;
}

async function call(client: Client, code: string, signal?: AbortSignal) {
  return CallToolResultSchema.parse(
    await client.callTool({ name: "codemode", arguments: { code } }, undefined, {
      ...(signal === undefined ? {} : { signal }),
    }),
  );
}

// The tests end the background processes with pkill.
describe.skipIf(process.platform === "win32")("the program", () => {
  test("lists its only tool before a background process runs", async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.map(({ name }) => name)).toEqual(["codemode"]);
    // Claude Code cuts a longer description.
    expect(tools[0]?.description?.length).toBeLessThanOrEqual(4096);
    expect(await chatSockets(directory)).toEqual([]);
  });

  test("gives text, pictures and failures over MCP", async () => {
    const client = await connect();
    expect(await call(client, `${PICTURE}; return "seen"`)).toMatchObject({
      isError: false,
      content: [
        { type: "image", mimeType: "image/png" },
        { type: "text", text: "seen" },
      ],
    });
    const failed = await call(client, 'throw new Error("no luck")');
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed.content)).toContain("no luck");
  });

  test("each MCP server is a chat of its own, and a cancelled call leaves it usable", async () => {
    const [first, second] = [await connect(), await connect()];
    await Promise.all([call(first, 'store("name", 1)'), call(second, 'store("name", 2)')]);
    await expect(call(first, 'await bash("sleep 20")', AbortSignal.timeout(300))).rejects.toThrow(
      "timeout",
    );
    expect((await call(first, 'return load("name")')).content.at(-1)).toMatchObject({ text: "1" });
    expect((await call(second, 'return load("name")')).content.at(-1)).toMatchObject({ text: "2" });
  });

  test("the command tells the result and the failure of a script", async () => {
    expect(await command(["codemode"], 'store("kept", 5); return "done"')).toEqual({
      code: 0,
      output: "done\n",
      errors: "",
    });
    expect((await command(["codemode"], 'return load("kept")')).output).toBe("5\n");
    const other = await command(["codemode", "--chat", "other"], 'return typeof load("kept")');
    expect(other.output).toBe("undefined\n");
    const failed = await command(["codemode"], 'throw new Error("no luck")');
    expect(failed.code).toBe(1);
    expect(failed.output).toContain("no luck");
  });

  test("the command puts a picture into a file", async () => {
    const { output } = await command(["codemode"], PICTURE);
    const file = /\[image: (.+\.png)\]/.exec(output)?.[1] ?? "";
    expect((await readFile(file)).subarray(1, 4).toString()).toBe("PNG");
  });

  test("the command without a script shows its guide, and rejects unknown options", async () => {
    const guide = await command(["codemode"]);
    expect(guide).toMatchObject({ code: 0, errors: "" });
    expect(guide.output).toContain("--chat");
    expect(await command(["codemode", "--help"], "return 1")).toEqual(guide);
    expect((await command(["codemode", "--unknown"], "return 1")).code).toBe(2);
    expect((await command(["unknown"])).code).toBe(2);
    expect(await chatSockets(directory)).toEqual([]);
  });
});
