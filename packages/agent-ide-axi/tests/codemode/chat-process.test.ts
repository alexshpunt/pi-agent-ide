import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { CallState } from "#src/codemode/call-state.ts";
import { ChatClient, type ChatClientOptions } from "#src/codemode/process/chat-client.ts";
import type { ScriptResult } from "#src/codemode/run-script.ts";
import { chatSockets, signalChatProcesses, sourceProgram } from "./chat-processes.ts";

const PROGRAM = {
  command: process.execPath,
  args: sourceProgram(import.meta.resolve("#src/codemode/process/main.ts")),
  version: "test",
};

// Each new process loads the modules from their TypeScript source.
vi.setConfig({ testTimeout: 40_000 });

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "chat-process-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await signalChatProcesses(directory, "TERM");
  await vi.waitUntil(async () => (await chatSockets(directory)).length === 0, { timeout: 10_000 });
  await rm(directory, { recursive: true, force: true });
});

function client(options: Partial<ChatClientOptions> = {}): ChatClient {
  return new ChatClient({ chat: "one", cwd: directory, program: PROGRAM, directory, ...options });
}

function textOf({ content }: ScriptResult): string {
  return content.map((item) => (item.type === "text" ? item.text : item.mimeType)).join("\n");
}

// The tests end the processes with pkill.
describe.skipIf(process.platform === "win32")("the background process of a chat", () => {
  test("two chats have their own folder, environment and store", async () => {
    const folders = ["a", "b"].map((name) => path.join(directory, name));
    const chats: ChatClient[] = [];
    for (const cwd of folders) {
      await mkdir(cwd);
      vi.stubEnv("CHAT_MARK", path.basename(cwd));
      const chat = client({ chat: cwd, cwd });
      chats.push(chat);
      await chat.run(`store("name", "${path.basename(cwd)}")`);
    }
    const code =
      'const { output } = await bash("pwd; echo $CHAT_MARK"); return output + load("name")';
    const results = await Promise.all(chats.map((chat) => chat.run(code)));
    expect(results.map(textOf)).toEqual(
      folders.map((folder, i) => `${folder}\n${"ab"[i]}\n${"ab"[i]}`),
    );
  });

  test("programs of one chat that start together share one process", async () => {
    const [first, second] = [client(), client()];
    await Promise.all([first.run('store("first", 1)'), second.run('store("second", 2)')]);
    expect(textOf(await first.run('return [load("first"), load("second")]'))).toBe("[1,2]");
    expect(await chatSockets(directory)).toHaveLength(1);
  });

  test("a script calls the tools of its caller", async () => {
    const inputSchema = { type: "object", properties: { city: { type: "string" } } };
    const callerTools = {
      tools: [
        { name: "sky__weather", description: "Tells the weather of a city.", inputSchema },
        { name: "sky__fail", description: "Fails." },
      ],
      call: (name: string, input: unknown) =>
        name === "sky__weather"
          ? Promise.resolve({ input, degrees: 20 })
          : Promise.reject(new Error("no sky")),
    };
    const code = `
      const weather = await tools.sky__weather({ city: "Oslo" });
      const error = await tools.sky__fail({}).catch(({ message }) => message);
      return [weather, error, ALL_TOOLS.find(({ name }) => name === "sky__weather"), await api("sky__weather"), await api()]`;
    const calls: CallState[] = [];
    const chat = client();
    const result = await chat.run(code, { callerTools, onCall: (state) => calls.push(state) });
    const [weather, error, listed, about, all] = JSON.parse(textOf(result)) as unknown[];
    expect(weather).toEqual({ input: { city: "Oslo" }, degrees: 20 });
    expect(error).toBe("no sky");
    expect(listed).toMatchObject({ description: "Tells the weather of a city." });
    expect(about).toContain("city");
    expect(all).toContain("sky__weather");
    const ended = calls.filter(({ status }) => status !== "in_progress");
    expect(ended.map(({ name, status }) => [name, status])).toEqual([
      ["sky__weather", "completed"],
      ["sky__fail", "failed"],
    ]);
  });

  test("a tool of the caller stops when its script ends", async () => {
    const stopped: string[] = [];
    const callerTools = {
      tools: [{ name: "slow", description: "Never ends." }],
      call: (name: string, _input: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            stopped.push(name);
            reject(new Error("stopped"));
          });
        }),
    };
    const chat = client();
    const code = '// @options: {"timeout_ms": 300}\nawait tools.slow({})';
    expect((await chat.run(code, { callerTools })).isError).toBe(true);
    await vi.waitFor(() => expect(stopped).toEqual(["slow"]));
  });

  test("the caller sets the limit of the output, and the script can change it", async () => {
    const chat = client();
    const long = 'return "word ".repeat(1000)';
    expect(textOf(await chat.run(long, { maxOutputTokens: 100 })).length).toBeLessThan(1000);
    const own = `// @options: {"max_output_tokens": 5000}\n${long}`;
    expect(textOf(await chat.run(own, { maxOutputTokens: 100 })).length).toBe(5000);
  });

  test("a cancelled script stops, and the chat goes on", async () => {
    const chat = client();
    await chat.run("return 1");
    const script = 'await bash("sleep 2"); await write("late.txt", "")';
    await expect(chat.run(script, { signal: AbortSignal.timeout(500) })).rejects.toThrow("timeout");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    const next = textOf(await chat.run('return await read(".")'));
    expect(next).toContain(".sock");
    expect(next).not.toContain("late.txt");
  });

  test("an unused process ends, and the next one has the store", async () => {
    const chat = client({ idleMs: 300 });
    await chat.run('store("kept", [1])');
    await expect.poll(() => chatSockets(directory), { timeout: 10_000 }).toEqual([]);
    expect(textOf(await chat.run('return load("kept")'))).toBe("[1]");
  });

  test("a background command keeps the process, and its end is told after the process ended", async () => {
    const chat = client({ idleMs: 300 });
    await chat.run('await bash("sleep 4; echo finished", { background: true })');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(await chatSockets(directory)).toHaveLength(1);
    await expect.poll(() => chatSockets(directory), { timeout: 20_000 }).toEqual([]);
    expect(textOf(await chat.run("return 1"))).toContain("finished");
  });

  test("a killed process fails its script, and the next script starts a new one", async () => {
    const chat = client();
    await chat.run('store("kept", 1)');
    const running = chat.run('await bash("touch running; sleep 30")');
    const failed = expect(running).rejects.toThrow("stopped while the script ran");
    await expect
      .poll(() => stat(path.join(directory, "running")).catch(() => undefined), { timeout: 5000 })
      .toBeDefined();
    await signalChatProcesses(directory, "KILL");
    await failed;
    expect(await chatSockets(directory)).toHaveLength(1);
    expect(textOf(await chat.run('return load("kept")'))).toBe("1");
  });

  test("an error tells why the process does not start", async () => {
    const program = { ...PROGRAM, args: ["--eval", 'throw new Error("no modules")'] };
    await expect(client({ program }).run("return 1")).rejects.toThrow(/code 1[\s\S]*no modules/u);
  });
});
