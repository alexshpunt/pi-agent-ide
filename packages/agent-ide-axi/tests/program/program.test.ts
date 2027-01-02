import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { json, text } from "node:stream/consumers";
import { stripVTControlCharacters } from "node:util";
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
const viewers: http.Server[] = [];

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
  for (const server of viewers.splice(0)) server.close();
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

async function connect(args: readonly string[] = []): Promise<Client> {
  const client = new Client({ name: "test", version: "1" });
  servers.push(client);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [...PROGRAM, "mcp", ...args],
      env: environment,
      cwd: directory,
    }),
  );
  return client;
}

async function call(
  client: Client,
  code: string,
  { signal, meta }: { signal?: AbortSignal; meta?: Record<string, unknown> } = {},
) {
  return CallToolResultSchema.parse(
    await client.callTool({ name: "codemode", arguments: { code }, _meta: meta }, undefined, {
      ...(signal === undefined ? {} : { signal }),
    }),
  );
}

interface ReportedCall {
  folder: string;
  script: Record<string, string>;
  call: { id: string; name: string; status: string; result?: { details: unknown } };
}

interface Notice {
  script: Record<string, string>;
  text: string;
}

/** A program that shows calls. It gives these statuses first, and then accepts each call. */
async function viewer(...refusals: number[]): Promise<ReportedCall[]> {
  const { calls } = await circus(refusals);
  return calls;
}

/** Shows the calls and takes the notices, each after its refusals. */
async function circus(refusals: number[] = [], refusedNotices: number[] = []) {
  const calls: ReportedCall[] = [];
  const notices: Notice[] = [];
  const socket = path.join(directory, "calls");
  const answer = async (request: http.IncomingMessage, response: http.ServerResponse) => {
    if (request.url === "/notices") {
      const notice = (await json(request)) as Notice;
      const refusal = refusedNotices.shift();
      if (refusal === undefined) notices.push(notice);
      response.writeHead(refusal ?? 202).end();
      return;
    }
    const reported = (await json(request)) as ReportedCall;
    const refusal = refusals.shift();
    if (refusal === undefined) calls.push(reported);
    response.writeHead(refusal ?? 200).end(JSON.stringify({ call: "c1" }));
  };
  const server = http.createServer((request, response) => void answer(request, response));
  server.listen(socket);
  await once(server, "listening");
  viewers.push(server);
  environment.CODEMODE_CALLS_SOCKET = socket;
  return { calls, notices };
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
    await expect(
      call(first, 'await bash("sleep 20")', { signal: AbortSignal.timeout(300) }),
    ).rejects.toThrow("timeout");
    expect((await call(first, 'return load("name")')).content.at(-1)).toMatchObject({ text: "1" });
    expect((await call(second, 'return load("name")')).content.at(-1)).toMatchObject({ text: "2" });
  });

  test("the background process of a chat ends with the MCP server of the chat", async () => {
    const client = await connect();
    await call(client, 'await bash("sleep 60", { background: true })');
    expect(await chatSockets(directory)).toHaveLength(1);
    await client.close();
    await expect.poll(() => chatSockets(directory), { timeout: 10_000 }).toEqual([]);
  });

  test("a program that shows calls gets each call of a script with its result", async () => {
    // It does not know the script at once, and then it has a fault.
    const calls = await viewer(409, 409, 500, 413);
    const code = 'await write("new.txt", "one\\n"); await bash("echo two")';
    await call(await connect(), code, { meta: { "ai.opencode/sessionID": "s1" } });

    const ended = () => calls.filter(({ call: { status } }) => status === "completed");
    await vi.waitUntil(() => ended().some(({ call: { name } }) => name === "bash"));
    expect(calls[0]).toMatchObject({ folder: directory, script: { session: "s1", code } });
    // The program found the script, so it does not have to look for it again.
    expect(calls.slice(1).every(({ script }) => script.call === "c1")).toBe(true);
    const names = calls.map(({ call: { name } }) => name);
    expect(names.indexOf("bash")).toBeGreaterThan(names.lastIndexOf("edit"));
    expect(ended().at(-2)?.call.result?.details).toMatchObject({
      results: [{ path: path.join(directory, "new.txt"), before: "", after: "one\n" }],
    });
    expect(ended().at(-1)?.call.result?.details).toMatchObject({ output: "two\n", exitCode: 0 });
  });

  test("a program that shows calls sees that a cancelled script stopped its command", async () => {
    const calls = await viewer();
    const user = new AbortController();
    const running = call(await connect(), 'await bash("sleep 20")', {
      signal: user.signal,
      meta: { "claudecode/toolUseId": "c1" },
    });
    const ended = expect(running).rejects.toThrow("stopped by the user");
    await vi.waitUntil(() => calls.length > 0, { timeout: 20_000 });
    user.abort(new Error("stopped by the user"));
    await ended;
    await vi.waitUntil(() => calls.at(-1)?.call.status === "cancelled", { timeout: 10_000 });
    expect(calls[0]).toMatchObject({ script: { call: "c1" }, call: { status: "in_progress" } });
  });

  test("the agent gets the end of a background command after its script, also when the program restarts", async () => {
    const { notices } = await circus([], [502, 409]);
    const client = await connect();
    await call(client, 'await bash("sleep 3; echo late", { background: true })', {
      meta: { "claudecode/toolUseId": "c1" },
    });
    await vi.waitUntil(() => notices.length > 0, { timeout: 15_000 });
    expect(notices.map(({ script }) => script)).toEqual([{ call: "c1" }]);
    expect(notices[0]?.text).toContain("late");
    expect((await call(client, "return 1")).content).toEqual([{ type: "text", text: "1" }]);
  }, 30_000);

  test("a script works when no program shows its calls", async () => {
    environment.CODEMODE_CALLS_SOCKET = path.join(directory, "missing");
    const result = await call(await connect(), 'return (await bash("echo one")).output', {
      meta: { callId: "c1" },
    });
    expect(result).toMatchObject({ isError: false, content: [{ text: "one\n" }] });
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

  test("the check tells whether scripts work", async () => {
    expect(await command(["check"])).toEqual({ code: 0, output: "", errors: "" });
    environment.TMPDIR = path.join(directory, "missing/because/a-file");
    await writeFile(path.join(directory, "missing"), "");
    const failed = await command(["check"]);
    expect(failed.code).toBe(1);
    expect(failed.errors).not.toBe("");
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

  describe("with the hooks for Codex", () => {
    const WAIT = `await bash("until [ -e go ]; do sleep 0.1; done; echo 42", { background: true });`;
    const meta = { callId: "c1", sessionId: "s1" };
    const hook = (input: Record<string, unknown>) =>
      command(["codex-hook"], JSON.stringify({ session_id: "s1", ...input }));
    const queued = () =>
      readFile(path.join(directory, "queued"), "utf8").then(
        (line) => JSON.parse(line) as string[],
        () => undefined,
      );

    /** Starts a command in the background, and the hook shows the changes of the script. */
    async function start(): Promise<void> {
      const bin = path.join(directory, "codex", "bin");
      await mkdir(bin, { recursive: true });
      await writeFile(
        path.join(bin, "codex.js"),
        `require("node:fs").writeFileSync("queued", JSON.stringify(process.argv.slice(2)));`,
      );
      environment.CODEX_MANAGED_PACKAGE_ROOT = path.dirname(bin);
      const client = await connect(["--codex-hooks"]);
      await call(client, `await write("a.txt", "first\\n"); ${WAIT}`, { meta });
      const shown = await hook({ hook_event_name: "PostToolUse", tool_use_id: "c1" });
      const { systemMessage } = JSON.parse(shown.output) as { systemMessage: string };
      expect(stripVTControlCharacters(systemMessage)).toBe("\na.txt  new, +1\n1 + first");
    }

    test("news after a turn are a queued message for the session", async () => {
      await start();
      expect(await hook({ hook_event_name: "Stop" })).toEqual({ code: 0, output: "", errors: "" });
      await writeFile(path.join(directory, "go"), "");
      const message = await vi.waitUntil(queued, { timeout: 10_000 });
      expect(message.slice(0, -1)).toEqual(["queue", "--thread", "s1", "--message"]);
      expect(message.at(-1)).toContain("42");
    });

    test("news during a turn come with its next script", async () => {
      await start();
      await writeFile(path.join(directory, "go"), "");
      const news = await vi.waitUntil(
        async () => {
          const { output } = await hook({ hook_event_name: "PostToolUse", tool_use_id: "c2" });
          const { hookSpecificOutput } = JSON.parse(output) as {
            hookSpecificOutput?: { additionalContext: string };
          };
          return hookSpecificOutput?.additionalContext;
        },
        { timeout: 10_000 },
      );
      expect(news).toContain("42");
      expect(await queued()).toBeUndefined();
    });
  });

  describe("with the plugin for Claude Code", () => {
    /** Runs a hook as Claude Code does. This process is the parent of the server, as Claude Code is. */
    const hook = (input: Record<string, unknown>) => {
      environment.CLAUDE_PID = String(process.pid);
      return command(["claude-hook"], JSON.stringify(input));
    };

    test("the hooks show the changed files and wake the agent after a background command", async () => {
      environment.CLAUDE_CODE_SESSION_ATTENDED = "0";
      const client = await connect(["--claude-plugin"]);
      // The command ends only after the script, also when a shell starts slowly.
      await writeFile(
        path.join(directory, "wait.cjs"),
        `const timer = setInterval(() => {
          if (!require("node:fs").existsSync("go")) return;
          clearInterval(timer);
          console.log(6 * 7);
        }, 100);`,
      );
      const code = `
        await write("a.txt", "first\\n");
        await edit("a.txt", (text) => text + "second\\n");
        await ${process.platform === "win32" ? "powershell" : "bash"}("node wait.cjs", { background: true });
        throw new Error("too late");
      `;
      await call(client, code, { meta: { "claudecode/toolUseId": "c1" } });
      const shown = await hook({ hook_event_name: "PostToolUseFailure", tool_use_id: "c1" });
      const { systemMessage } = JSON.parse(shown.output) as { systemMessage: string };
      expect(stripVTControlCharacters(systemMessage)).toBe(
        "\na.txt  new, +2\n1 + first\n2 + second",
      );

      await writeFile(path.join(directory, "go"), "");
      const woken = await hook({ hook_event_name: "Stop" });
      expect(woken).toMatchObject({ code: 2, output: "" });
      expect(woken.errors).toContain("42");
      // Nothing runs any more, so a session that ends after its turn does not wait.
      expect(await hook({ hook_event_name: "Stop" })).toMatchObject({ code: 0, errors: "" });
    });

    test("a hook does nothing without the server and before the first script", async () => {
      expect(await hook({ hook_event_name: "Stop" })).toMatchObject({ code: 0, errors: "" });
      environment.CLAUDE_CODE_SESSION_ATTENDED = "1";
      await connect(["--claude-plugin"]);
      expect(await hook({ hook_event_name: "Stop" })).toMatchObject({ code: 0, errors: "" });
    });
  });
});
