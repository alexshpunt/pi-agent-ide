import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { createLocalProviders } from "#agent-data/local/index.ts";

const packageRoot = path.dirname(import.meta.dirname);
const repositoryRoot = path.dirname(path.dirname(packageRoot));
type RpcEvent = Record<string, unknown>;
type Snapshot = {
  version: number;
  sessionId: string;
  incarnation: number;
  revision: number;
  phase: string;
  view: string;
  taskId: string | null;
  summary: {
    title: string | null;
    status: string | null;
    state: { text: string } | null;
    milestones: { text: string }[];
  } | null;
};

class RpcPi {
  readonly events: RpcEvent[] = [];
  readonly child: ChildProcessWithoutNullStreams;
  private output = "";
  private stderr = "";
  private exited = false;
  private sequence = 0;

  constructor(cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(
      process.env.TASK_SUMMARY_PI_BIN ?? path.join(repositoryRoot, "node_modules/.bin/pi"),
      [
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
        "-e",
        path.join(repositoryRoot, "src/pi-agent-ide.ts"),
        "-e",
        path.join(packageRoot, "src/index.ts"),
        "-e",
        path.join(packageRoot, "tests/fixtures/task-summary-provider.mjs"),
        "--model",
        "task-summary-fixture/model",
        "--tools",
        "bind_task",
        "--session-dir",
        path.join(cwd, "sessions"),
      ],
      { cwd, env, stdio: "pipe" },
    );
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (text: string) => {
      this.stderr += text;
    });
    this.child.stdout.on("data", (text: string) => {
      this.output += text;
      let newline: number;
      while ((newline = this.output.indexOf("\n")) !== -1) {
        const line = this.output.slice(0, newline);
        this.output = this.output.slice(newline + 1);
        if (line.trim()) this.events.push(JSON.parse(line) as RpcEvent);
      }
    });
    this.child.on("exit", () => {
      this.exited = true;
    });
    this.child.stdin.on("error", () => {});
  }

  async waitFor(predicate: (event: RpcEvent) => boolean, from = 0): Promise<RpcEvent> {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const event = this.events.slice(from).find(predicate);
      if (event) return event;
      if (this.exited) throw new Error(`Pi exited: ${this.stderr}`);
      await delay(20);
    }
    throw new Error(
      `Timed out waiting for RPC event. stderr: ${this.stderr}; events: ${JSON.stringify(this.events)}`,
    );
  }

  async request(type: string, fields: RpcEvent = {}): Promise<RpcEvent> {
    const id = `request-${++this.sequence}`;
    this.child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    const response = await this.waitFor((event) => event.type === "response" && event.id === id);
    if (response.success !== true)
      throw new Error(`RPC request failed: ${JSON.stringify(response)}`);
    return response;
  }

  async stop(): Promise<void> {
    if (this.exited) return;
    const exit = new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
    this.child.kill("SIGTERM");
    await exit;
  }
}

function snapshot(event: RpcEvent): Snapshot | undefined {
  if (
    event.type !== "extension_ui_request" ||
    event.method !== "setStatus" ||
    event.statusKey !== "agent-data-task-summary" ||
    typeof event.statusText !== "string"
  )
    return undefined;
  return JSON.parse(event.statusText) as Snapshot;
}

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (
      await access(file).then(
        () => true,
        () => false,
      )
    )
      return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${file}`);
}

test("RPC panel controls update a bound task during streaming without queuing a model message", async () => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "task-summary-rpc-"));
  const cwd = path.join(scratch, "workspace");
  const data = path.join(scratch, "data");
  const agentDir = path.join(scratch, "agent");
  const requests = path.join(scratch, "requests");
  await Promise.all([cwd, data, agentDir, requests].map((dir) => mkdir(dir)));
  const providers = createLocalProviders({ folder: data, taskPrefix: "TEST" });
  const { task } = await providers.tasks.create({
    title: "RPC task fixture",
    status: "In Progress",
  });
  await providers.state.writeSection(task.id, "state", "Current: RPC fixture state", {
    expectedVersion: 0,
    author: "test",
  });
  await providers.milestones.append(task.id, { body: "RPC fixture milestone", author: "test" });
  const config = path.join(scratch, "agent-data.json");
  const busy = path.join(scratch, "busy");
  const gate = path.join(scratch, "gate");
  await writeFile(
    config,
    JSON.stringify({
      projects: {
        [cwd]: {
          providers: { tasks: "local", state: "local", milestones: "local" },
          local: { folder: data, taskPrefix: "TEST" },
        },
      },
    }),
  );
  const pi = new RpcPi(cwd, {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_AGENT_DATA_CONFIG: config,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_AGENT_IDE_TEST_SKIP_GUIDE_GATE: "1",
    HC_TERMINAL_ID: "",
    TASK_SUMMARY_TASK: task.id,
    TASK_SUMMARY_BUSY: busy,
    TASK_SUMMARY_GATE: gate,
    TASK_SUMMARY_REQUESTS: requests,
  });
  try {
    const initial = await pi.waitFor((event) => snapshot(event)?.phase === "unbound");
    expect(snapshot(initial)).toMatchObject({
      version: 1,
      view: "card",
      taskId: null,
      summary: null,
    });
    const commands = await pi.request("get_commands");
    const available = commands.data as { commands: { name: string }[] };
    expect(available.commands.some((command) => command.name === "agent-data-task-panel")).toBe(
      true,
    );
    await pi.request("prompt", { message: "Bind the fixture task." });
    const closed = await pi.waitFor((event) => {
      const value = snapshot(event);
      return value?.taskId === task.id && value.summary?.title === "RPC task fixture";
    });
    const token = snapshot(closed);
    if (!token) throw new Error("Missing bound snapshot");
    expect(token.view).toBe("card");
    expect(token.summary).toMatchObject({ status: "In Progress", state: null, milestones: [] });
    await waitForFile(busy);
    const state = await pi.request("get_state");
    expect(state.data).toMatchObject({ isStreaming: true, pendingMessageCount: 0 });
    const beforeMessages = (await pi.request("get_messages")).data;
    const beforeEntries = (await pi.request("get_entries")).data;
    const controlEventsStart = pi.events.length;
    const control = async (action: string, requestId?: string) => {
      const response = await pi.request("prompt", {
        message: `/agent-data-task-panel ${JSON.stringify({ action, sessionId: token.sessionId, incarnation: token.incarnation, ...(requestId ? { requestId } : {}) })}`,
      });
      expect(response.data).toMatchObject({ disposition: "handled" });
    };
    let from = pi.events.length;
    await control("open");
    const readyEvent = await pi.waitFor((event) => snapshot(event)?.phase === "ready", from);
    const ready = snapshot(readyEvent);
    expect(ready).toMatchObject({
      taskId: task.id,
      view: "full",
      summary: {
        state: { text: "Current: RPC fixture state" },
        milestones: [{ text: "RPC fixture milestone" }],
      },
    });
    expect(ready?.revision).toBeGreaterThan(token.revision);
    from = pi.events.length;
    await control("state", "full-state-1");
    const fullState = await pi.waitFor(
      (event) =>
        event.type === "extension_ui_request" &&
        event.statusKey === "agent-data-task-state" &&
        typeof event.statusText === "string" &&
        (JSON.parse(event.statusText) as { phase: string }).phase === "ready",
      from,
    );
    expect(JSON.parse(String(fullState.statusText))).toMatchObject({
      taskId: task.id,
      requestId: "full-state-1",
      text: "Current: RPC fixture state",
      truncated: false,
    });
    const largeBody = "\u0001".repeat(200_000);
    await providers.state.writeSection(task.id, "state", largeBody, {
      expectedVersion: 1,
      author: "test",
    });
    from = pi.events.length;
    await control("state", "large-state");
    const largeState = await pi.waitFor(
      (event) =>
        event.type === "extension_ui_request" &&
        event.statusKey === "agent-data-task-state" &&
        typeof event.statusText === "string" &&
        (JSON.parse(event.statusText) as { phase: string }).phase === "ready",
      from,
    );
    expect(JSON.parse(String(largeState.statusText))).toMatchObject({
      requestId: "large-state",
      text: largeBody,
      truncated: false,
    });
    expect(Buffer.byteLength(JSON.stringify(largeState), "utf8") + 1).toBeLessThan(2 * 1024 * 1024);
    await control("close");
    from = pi.events.length;
    await control("retry");
    await pi.waitFor((event) => snapshot(event)?.phase === "ready", from);
    await control("close");
    from = pi.events.length;
    await control("open");
    await pi.waitFor((event) => snapshot(event)?.phase === "ready", from);
    const during = await pi.request("get_state");
    expect(during.data).toMatchObject({ isStreaming: true, pendingMessageCount: 0 });
    expect((await pi.request("get_messages")).data).toEqual(beforeMessages);
    expect((await pi.request("get_entries")).data).toEqual(beforeEntries);
    expect(
      pi.events
        .slice(controlEventsStart)
        .some(
          (event) => event.type === "extension_ui_request" && event.method === "set_editor_text",
        ),
    ).toBe(false);
    expect(await readFile(path.join(requests, "1.json"), "utf8")).not.toContain(
      "/agent-data-task-panel",
    );
    await writeFile(gate, "release");
    await pi.waitFor((event) => event.type === "agent_settled");
    expect(JSON.stringify((await pi.request("get_messages")).data)).not.toContain(
      "/agent-data-task-panel",
    );
    const commandsFile = path.join(scratch, "non-rpc-commands.json");
    const args = pi.child.spawnargs.slice(1);
    args[args.indexOf("rpc")] = "json";
    args.push(
      "-e",
      path.join(packageRoot, "tests/fixtures/task-summary-commands.mjs"),
      "-p",
      "Check commands.",
    );
    const nonRpc = spawn(pi.child.spawnfile, args, {
      cwd,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        PI_AGENT_DATA_CONFIG: config,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_AGENT_IDE_TEST_SKIP_GUIDE_GATE: "1",
        HC_TERMINAL_ID: "",
        TASK_SUMMARY_TASK: task.id,
        TASK_SUMMARY_BUSY: busy,
        TASK_SUMMARY_GATE: gate,
        TASK_SUMMARY_REQUESTS: requests,
        TASK_SUMMARY_COMMANDS_FILE: commandsFile,
      },
      stdio: "ignore",
    });
    const nonRpcExit = await new Promise<number | null>((resolve, reject) => {
      nonRpc.once("error", reject);
      nonRpc.once("exit", resolve);
    });
    expect(nonRpcExit).toBe(0);
    const nonRpcCommands = JSON.parse(await readFile(commandsFile, "utf8")) as {
      mode: string;
      commands: { name: string }[];
    };
    expect(nonRpcCommands.mode).toBe("json");
    expect(
      nonRpcCommands.commands.some((command) => command.name === "agent-data-task-panel"),
    ).toBe(false);
    if (process.platform === "linux") {
      const tuiFile = path.join(scratch, "tui-commands.json");
      const tuiArgs = pi.child.spawnargs.slice(1);
      tuiArgs.splice(tuiArgs.indexOf("--mode"), 2);
      tuiArgs.push("-e", path.join(packageRoot, "tests/fixtures/task-summary-commands.mjs"));
      const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
      const tuiCommand = [pi.child.spawnfile, ...tuiArgs].map(quote).join(" ");
      const tui = spawn("script", ["-q", "-c", tuiCommand, "/dev/null"], {
        cwd,
        env: {
          ...process.env,
          TERM: "xterm-256color",
          PI_CODING_AGENT_DIR: agentDir,
          PI_AGENT_DATA_CONFIG: config,
          PI_OFFLINE: "1",
          PI_SKIP_VERSION_CHECK: "1",
          PI_AGENT_IDE_TEST_SKIP_GUIDE_GATE: "1",
          HC_TERMINAL_ID: "",
          TASK_SUMMARY_COMMANDS_FILE: tuiFile,
        },
        detached: true,
        stdio: "pipe",
      });
      tui.stdout.resume();
      tui.stderr.resume();
      const exited = new Promise<void>((resolve) => tui.once("exit", () => resolve()));
      try {
        await waitForFile(tuiFile);
        const commands = JSON.parse(await readFile(tuiFile, "utf8")) as {
          mode: string;
          commands: { name: string }[];
        };
        expect(commands.mode).toBe("tui");
        expect(commands.commands.some((command) => command.name === "agent-data-task-panel")).toBe(
          false,
        );
      } finally {
        if (tui.pid && tui.exitCode === null) process.kill(-tui.pid, "SIGTERM");
        await exited;
      }
    }
  } finally {
    await writeFile(gate, "release");
    await pi.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 90000);
