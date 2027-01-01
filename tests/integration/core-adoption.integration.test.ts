import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { HerdrFramedClient } from "#src/plugins/pi-agent-ide-terminal/src/herdr-framed-client.ts";

const exec = promisify(execFile);
const deadlineMs = 20_000;

type RecordValue = Record<string, unknown>;
type TerminalRecord = {
  address: string;
  state: string;
  parent?: string;
  labels?: Record<string, string>;
};
type TerminalList = { terminals: TerminalRecord[] };
type Entry = {
  type: string;
  customType?: string;
  details?: { sessions?: { id?: string }[] };
};

// A deterministic provider drives the real agent; the pending snapshot is read from the same
// event contract used by the host rather than from the manager's implementation.
const provider = `
import { writeFile } from "node:fs/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
export default function fixture(pi) {
  let calls = 0;
  pi.registerProvider("adoption-fixture", {
    api: "anthropic-messages", baseUrl: "https://fixture.invalid", apiKey: "fixture",
    models: [{ id: "model", name: "Fixture", reasoning: false, input: ["text"],
      contextWindow: 32768, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model) {
      const current = calls++;
      const call = current === 0 ? (process.env.ADOPTION_PHASE === "start"
        ? { type: "toolCall", id: "launch", name: "bash", arguments: {
            name: "adoption-test", background: true,
            command: "printf 'ADOPTION-BEFORE\\\\n'; printf 'start\\\\n' >> starts; while [ ! -f gate ]; do sleep 0.05; done; if [ -f input-required ]; then IFS= read -r value; printf 'ADOPTION-INPUT:%s\\\\n' $value; fi; printf 'ADOPTION-AFTER\\\\n'" } }
        : { type: "toolCall", id: "inspect", name: "read", arguments: { path: "shell:adoption-test" } })
        : current === 1 && process.env.ADOPTION_INPUT === "1"
          ? { type: "toolCall", id: "send-input", name: "write", arguments: { path: "shell:adoption-test", content: "accepted\\n" } }
          : undefined;
      const content = call ? [call] : [{ type: "text", text: "Done" }];
      const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: Date.now(), stopReason: call ? "toolUse" : "stop", content,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      if (call) {
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
      } else {
        stream.push({ type: "text_start", contentIndex: 0, partial: message });
        stream.push({ type: "text_delta", contentIndex: 0, delta: "Done", partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: "Done", partial: message });
      }
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end();
      return stream;
    },
  });
  pi.on("agent_settled", async (_event, ctx) => {
    const pending = [];
    pi.events.emit("agent:pending-work", { version: 1, add: (item) => pending.push(item), purpose: "pane-handoff" });
    await writeFile(process.env.ADOPTION_PENDING, JSON.stringify(pending));
  });
}
`;

// This provider records protocol events outside the terminal so `circus restart` can replace the
// actual Pi process without a test-owned RPC pipe keeping it alive.
const restartProvider = provider
  .replace(
    'import { writeFile } from "node:fs/promises";',
    `import { writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";`,
  )
  .replace(
    "export default function fixture(pi) {",
    `export default function fixture(pi) {
  process.env.ADOPTION_PHASE = existsSync(process.env.ADOPTION_SESSION) ? "resume" : "start";
  pi.on("session_start", async (_event, ctx) => {
    await writeFile(process.env.ADOPTION_READY + process.env.ADOPTION_PHASE, "ready");
  });
  pi.on("tool_execution_end", async (event) => {
    await writeFile(process.env.ADOPTION_RESULT + event.toolCallId, JSON.stringify(event));
  });`,
  )
  .replace(
    "const pending = [];",
    `await writeFile(process.env.ADOPTION_SESSION, ctx.sessionManager.getSessionFile());
    const pending = [];`,
  );

class RpcPi {
  readonly events: RecordValue[] = [];
  readonly process: ChildProcessWithoutNullStreams;
  #pending = "";
  #stderr = "";
  #sequence = 0;
  #exited = false;

  constructor(root: string, env: NodeJS.ProcessEnv, fixture: string, session?: string) {
    const args = [
      "--mode",
      "rpc",
      "--no-extensions",
      "--no-context-files",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-mcp",
      "--approve",
      "--offline",
      "--extension",
      path.resolve("src/pi-agent-ide.ts"),
      "--extension",
      fixture,
      "--model",
      "adoption-fixture/model",
      "--tools",
      "bash,read,write",
      ...(session ? ["--session", session] : ["--session-dir", path.join(root, "sessions")]),
    ];
    this.process = spawn(process.env.PI_COMMAND ?? "pi", args, { cwd: root, env, stdio: "pipe" });
    this.process.stdout.setEncoding("utf8");
    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (chunk: string) => {
      this.#stderr += chunk;
    });
    this.process.stdout.on("data", (chunk: string) => {
      this.#pending += chunk;
      let newline: number;
      while ((newline = this.#pending.indexOf("\n")) !== -1) {
        const line = this.#pending.slice(0, newline);
        this.#pending = this.#pending.slice(newline + 1);
        if (line.trim()) this.events.push(JSON.parse(line) as RecordValue);
      }
    });
    this.process.on("exit", () => {
      this.#exited = true;
    });
    // Shutdown intentionally kills the process while its pipes may still be open.
    this.process.stdin.on("error", () => {});
  }

  async waitFor(predicate: (event: RecordValue) => boolean, from = 0): Promise<RecordValue> {
    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
      const event = this.events.slice(from).find(predicate);
      if (event) return event;
      if (this.#exited) throw new Error(`Pi exited before the expected event: ${this.#stderr}`);
      await delay(20);
    }
    throw new Error(
      `Timed out waiting for Pi event: ${this.#stderr}\n${JSON.stringify(this.events)}`,
    );
  }

  async request(type: string, fields: RecordValue = {}): Promise<RecordValue> {
    const id = `request-${++this.#sequence}`;
    this.process.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    const result = await this.waitFor((event) => event.type === "response" && event.id === id);
    if (result.success !== true) throw new Error(`Pi ${type} failed: ${JSON.stringify(result)}`);
    return result;
  }

  async prompt(): Promise<void> {
    const from = this.events.length;
    await this.request("prompt", { message: "Inspect the terminal." });
    await this.waitFor((event) => event.type === "agent_settled", from);
  }

  async kill(): Promise<void> {
    if (this.#exited) return;
    const exit = new Promise<void>((resolve) => this.process.once("exit", () => resolve()));
    this.process.kill("SIGKILL");
    await exit;
  }
}

async function waitUntil<T>(get: () => Promise<T | undefined>, description: string): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const value = await get();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function entries(file: string): Promise<Entry[]> {
  const content = await readFile(file, "utf8");
  return content
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Entry);
}

function notices(history: Entry[], id: string): number {
  return history
    .filter(
      (entry) => entry.type === "custom_message" && entry.customType === "terminal-completion",
    )
    .flatMap((entry) => entry.details?.sessions ?? [])
    .filter((session) => session.id === id).length;
}

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1").each(["after-attach", "between-processes"])(
  "adopts a Core terminal and delivers its completion once (%s)",
  async (finish: string) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-adoption-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: path.join(root, "home"),
      PI_CODING_AGENT_DIR: path.join(root, "agent"),
      HC_SESSION: "pi-adoption-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      PI_AGENT_IDE_TEST_SKIP_GUIDE_GATE: "1",
      SHELL: "/bin/bash",
    };
    delete env.HC_TERMINAL_ID;
    delete env.HC_SCOPE;
    delete env.HC_TERMINAL_SOCKET;
    const children: RpcPi[] = [];
    let started = false;
    let client: HerdrFramedClient | undefined;
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      await exec("circus", ["server", "start"], { env });
      started = true;
      const connection = spawn("circus", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
      connection.stderr.resume();
      client = new HerdrFramedClient(connection.stdout, connection.stdin, connection);
      await client.open();
      const parent = (await client.call("terminal.run", {
        argv: ["/bin/sh", "-c", "sleep 120"],
        no_parent: true,
        no_notify: true,
      })) as { address: string };
      const fixture = path.join(root, "provider.mjs");
      await writeFile(fixture, provider);
      const piEnv = {
        ...env,
        HC_TERMINAL_ID: parent.address,
        ADOPTION_PENDING: path.join(root, "pending.json"),
        ADOPTION_INPUT: "0",
      };
      const launch = new RpcPi(root, { ...piEnv, ADOPTION_PHASE: "start" }, fixture);
      children.push(launch);
      await launch.prompt();
      const state = await launch.request("get_state");
      const sessionFile = (state.data as { sessionFile?: string }).sessionFile;
      expect(sessionFile).toBeTruthy();
      if (!sessionFile) throw new Error("Pi did not expose a session file");
      const activeClient = client;
      const list = async (): Promise<TerminalRecord[]> =>
        ((await activeClient.call("terminal.list", { all: true })) as TerminalList).terminals;
      const shell = await waitUntil(
        async () =>
          (await list()).find((terminal) => {
            if (terminal.parent !== parent.address || !terminal.labels?.["pi.shell"]) return false;
            return (
              (JSON.parse(terminal.labels["pi.shell"]) as { name?: string }).name ===
              "adoption-test"
            );
          }),
        "the launched Core terminal",
      );
      const rawLabel = shell.labels?.["pi.shell"];
      if (!rawLabel) throw new Error("Core terminal has no shell label");
      const label = JSON.parse(rawLabel) as { session: string };
      expect(shell.state).toBe("live");
      await launch.kill();
      expect((await list()).find((terminal) => terminal.address === shell.address)?.state).toBe(
        "live",
      );
      if (finish === "between-processes") {
        await writeFile(path.join(root, "gate"), "release");
        await waitUntil(async () => {
          const record = (await list()).find((terminal) => terminal.address === shell.address);
          return record && record.state !== "live" ? record : undefined;
        }, "terminal completion before restart");
      }
      if (finish === "after-attach") await writeFile(path.join(root, "input-required"), "1");
      const resumed = new RpcPi(
        root,
        {
          ...piEnv,
          ADOPTION_PHASE: "resume",
          ADOPTION_INPUT: finish === "after-attach" ? "1" : "0",
        },
        fixture,
        sessionFile,
      );
      children.push(resumed);
      await resumed.prompt();
      const inspection = await resumed.waitFor(
        (event) => event.type === "tool_execution_end" && event.toolCallId === "inspect",
      );
      expect(inspection.isError).toBe(false);
      expect(JSON.stringify(inspection)).toContain("ADOPTION-BEFORE");
      if (finish === "after-attach") {
        const input = await resumed.waitFor(
          (event) => event.type === "tool_execution_end" && event.toolCallId === "send-input",
        );
        expect(input.isError).toBe(false);
        const pending = JSON.parse(await readFile(path.join(root, "pending.json"), "utf8")) as {
          kind?: string;
          wakes?: boolean;
        }[];
        expect(pending.some((work) => work.kind === "shell" && work.wakes === true)).toBe(true);
        expect(notices(await entries(sessionFile), label.session)).toBe(0);
        expect((await list()).find((terminal) => terminal.address === shell.address)?.state).toBe(
          "live",
        );
        await writeFile(path.join(root, "gate"), "release");
      } else {
        expect(JSON.stringify(inspection)).toContain("ADOPTION-AFTER");
      }
      await waitUntil(
        async () => (notices(await entries(sessionFile), label.session) === 1 ? true : undefined),
        "one completion notice",
      );
      expect(await readFile(path.join(root, "starts"), "utf8")).toBe("start\n");
      await resumed.kill();
      const again = new RpcPi(root, { ...piEnv, ADOPTION_PHASE: "resume" }, fixture, sessionFile);
      children.push(again);
      await again.prompt();
      const restored = await again.waitFor(
        (event) => event.type === "tool_execution_end" && event.toolCallId === "inspect",
      );
      expect(restored.isError).toBe(false);
      expect(JSON.stringify(restored)).toContain("ADOPTION-AFTER");
      if (finish === "after-attach")
        expect(JSON.stringify(restored)).toContain("ADOPTION-INPUT:accepted");
      await delay(500);
      expect(notices(await entries(sessionFile), label.session)).toBe(1);
    } finally {
      for (const child of children) await child.kill();
      client?.close();
      if (started) await exec("circus", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

it.skipIf(process.env.PI_HERDR_CORE_LIVE !== "1")(
  "adopts the same running shell after circus restarts its Pi terminal",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pi-core-restart-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: path.join(root, "home"),
      PI_CODING_AGENT_DIR: path.join(root, "agent"),
      HC_SESSION: "pi-restart-test",
      HC_SOCKET: path.join(root, "core.sock"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      PI_AGENT_IDE_TEST_SKIP_GUIDE_GATE: "1",
      SHELL: "/bin/bash",
    };
    delete env.HC_TERMINAL_ID;
    delete env.HC_SCOPE;
    delete env.HC_TERMINAL_SOCKET;
    let started = false;
    let client: HerdrFramedClient | undefined;
    try {
      await mkdir(path.join(root, "home"), { recursive: true });
      await mkdir(path.join(root, "sessions"), { recursive: true });
      const fixture = path.join(root, "provider.mjs");
      await writeFile(fixture, restartProvider);
      await exec("circus", ["server", "start"], { env });
      started = true;
      const connection = spawn("circus", ["connect"], { env, stdio: ["pipe", "pipe", "pipe"] });
      connection.stderr.resume();
      client = new HerdrFramedClient(connection.stdout, connection.stdin, connection);
      await client.open();
      const args = [
        process.env.PI_COMMAND ?? "pi",
        "--mode",
        "rpc",
        "--no-extensions",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-mcp",
        "--approve",
        "--offline",
        "--extension",
        path.resolve("src/pi-agent-ide.ts"),
        "--extension",
        fixture,
        "--model",
        "adoption-fixture/model",
        "--tools",
        "bash,read,write",
        "--session-id",
        "bb8c31b7-e52b-4bb5-b245-7279bf1f6b3f",
        "--session-dir",
        path.join(root, "sessions"),
      ];
      const overrides = {
        ADOPTION_SESSION: path.join(root, "session-file"),
        ADOPTION_READY: path.join(root, "ready-"),
        ADOPTION_RESULT: path.join(root, "result-"),
        ADOPTION_PENDING: path.join(root, "pending.json"),
        ADOPTION_INPUT: "1",
      };
      const parent = (await client.call("terminal.run", {
        argv: args,
        cwd: root,
        env: overrides,
        no_parent: true,
        no_notify: true,
        keep: true,
        recover: { command: args, folder: root, env: overrides },
      })) as { address: string };
      const readWhenPresent = async (file: string): Promise<string | undefined> => {
        try {
          return await readFile(file, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        }
      };
      const waitFile = (file: string) =>
        waitUntil(async () => (await readWhenPresent(file)) || undefined, file);
      const prompt = () =>
        exec(
          "circus",
          [
            "send",
            "--force",
            parent.address,
            JSON.stringify({ type: "prompt", message: "Inspect the terminal." }),
          ],
          { env },
        );
      await waitFile(`${overrides.ADOPTION_READY}start`);
      await prompt();
      const sessionFile = await waitFile(overrides.ADOPTION_SESSION);
      const activeClient = client;
      const list = async () =>
        ((await activeClient.call("terminal.list", { all: true })) as TerminalList).terminals;
      const shell = await waitUntil(
        async () =>
          (await list()).find((terminal) => {
            if (terminal.parent !== parent.address || !terminal.labels?.["pi.shell"]) return false;
            return (
              (JSON.parse(terminal.labels["pi.shell"]) as { name?: string }).name ===
              "adoption-test"
            );
          }),
        "the launched shell",
      );
      const rawLabel = shell.labels?.["pi.shell"];
      if (!rawLabel) throw new Error("Core terminal has no shell label");
      const label = JSON.parse(rawLabel) as { session: string };
      await writeFile(path.join(root, "input-required"), "1");
      await exec("circus", ["restart", parent.address], { env });
      await waitFile(`${overrides.ADOPTION_READY}resume`);
      expect((await list()).find((terminal) => terminal.address === shell.address)?.state).toBe(
        "live",
      );
      await prompt();
      const inspected = JSON.parse(
        await waitFile(`${overrides.ADOPTION_RESULT}inspect`),
      ) as RecordValue;
      const input = JSON.parse(
        await waitFile(`${overrides.ADOPTION_RESULT}send-input`),
      ) as RecordValue;
      expect(inspected.isError).toBe(false);
      expect(JSON.stringify(inspected)).toContain("ADOPTION-BEFORE");
      expect(input.isError).toBe(false);
      expect(notices(await entries(sessionFile), label.session)).toBe(0);
      await writeFile(path.join(root, "gate"), "release");
      await waitUntil(
        async () => (notices(await entries(sessionFile), label.session) === 1 ? true : undefined),
        "one completion notice after circus restart",
      );
      expect(await readFile(path.join(root, "starts"), "utf8")).toBe("start\n");
      await delay(500);
      expect(notices(await entries(sessionFile), label.session)).toBe(1);
    } finally {
      client?.close();
      if (started) await exec("circus", ["server", "stop"], { env });
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);
