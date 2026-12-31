import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { Type } from "typebox";
import { Value } from "typebox/value";

const LIMIT_MS = 15_000;
/** Tools of Codex that scripts have in another way. */
const UNWANTED = ["shell", "exec_command", "write_stdin", "apply_patch", "view_image"];
/** One function of ours, the tools that scripts have, and one call to Codex. */
const SCRIPT = `const names = ALL_TOOLS.map(({ name }) => name);
if (names.includes("list_mcp_resources")) await tools.list_mcp_resources({});
return JSON.stringify({ output: (await bash("echo works")).output, names });`;

const Named = Type.Object({
  name: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
});
/** A namespace has tools of its own. */
const Tool = Type.Intersect([Named, Type.Object({ tools: Type.Optional(Type.Array(Named)) })]);
/** Codex names its tools in one of two places. */
const Request = Type.Object({
  tools: Type.Optional(Type.Array(Tool)),
  input: Type.Array(
    Type.Object({
      type: Type.String(),
      tools: Type.Optional(Type.Array(Tool)),
      output: Type.Optional(Type.Unknown()),
    }),
  ),
});
const Message = Type.Object({
  id: Type.Optional(Type.Number()),
  method: Type.Optional(Type.String()),
  result: Type.Optional(Type.Unknown()),
  error: Type.Optional(Type.Unknown()),
  params: Type.Optional(Type.Unknown()),
});
const Item = Type.Object({
  item: Type.Object({ type: Type.String(), status: Type.Optional(Type.String()) }),
});
const ThreadStarted = Type.Object({ thread: Type.Object({ id: Type.String() }) });

export interface CodexCheck {
  /** The command that runs Codex with our scripts. */
  readonly command: readonly [string, ...string[]];
  readonly environment: NodeJS.ProcessEnv;
}

/**
 * Runs one turn of Codex with a model that is a part of this check. It fails with the reason if this
 * version of Codex does not work with our scripts: it does not promise that they stay possible.
 */
export async function checkCodex({ command, environment }: CodexCheck): Promise<void> {
  const home = await mkdtemp(path.join(os.tmpdir(), "codemode-check-"));
  const model = new StandInModel();
  const cancelled = AbortSignal.timeout(LIMIT_MS);
  let codex: ChildProcess | undefined;
  try {
    const project = path.join(home, "project");
    await mkdir(project);
    await writeFile(path.join(home, "config.toml"), configuration(await model.listen()));
    const [program, ...args] = command;
    codex = spawn(program, [...args, "app-server"], {
      cwd: project,
      env: { ...environment, CODEX_HOME: home },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const isShown = await untilAborted(runTurn(codex, project), cancelled);
    model.verify();
    if (!isShown) throw new Error("Codex did not tell its client about the script.");
  } finally {
    model.close();
    codex?.stdin?.end();
    codex?.kill();
    // Codex can still write there while it ends.
    await rm(home, { recursive: true, force: true, maxRetries: 10 });
  }
}

function configuration(port: number): string {
  return `model_provider = "check"
approval_policy = "never"
[model_providers.check]
name = "check"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
`;
}

/** The first answer of the model is a script, and the second one ends the turn. */
class StandInModel {
  readonly #server = http.createServer((request, response) => {
    void this.#answer(request, response).catch((error: unknown) => {
      this.#failure = error as Error;
      response.destroy();
    });
  });
  readonly #requests: Type.Static<typeof Request>[] = [];
  #failure: Error | undefined;

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    return (this.#server.address() as AddressInfo).port;
  }

  close(): void {
    this.#server.close();
    this.#server.closeAllConnections();
  }

  async #answer(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (request.method !== "POST" || request.url?.endsWith("/responses") !== true) {
      response.writeHead(404).end("{}");
      return;
    }
    this.#requests.push(Value.Parse(Request, await json(request)));
    const id = `response_${this.#requests.length}`;
    const item =
      this.#requests.length === 1
        ? { type: "custom_tool_call", id: "item_1", call_id: "call_1", name: "exec", input: SCRIPT }
        : {
            type: "message",
            id: "item_2",
            role: "assistant",
            content: [{ type: "output_text", text: "done" }],
          };
    const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
    const events = [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, usage } },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    );
  }

  /** Looks at the tools of the model and at the result of the script. */
  verify(): void {
    if (this.#failure !== undefined) throw this.#failure;
    const [first, second] = this.#requests;
    if (first === undefined || second === undefined)
      throw new Error("Codex did not give the result of a script to the model.");
    const tools = [
      ...(first.tools ?? []),
      ...first.input.flatMap((item) => item.tools ?? []),
    ].flatMap((tool) => [tool, ...(tool.tools ?? [])]);
    const script = tools.find(({ name }) => name === "exec");
    if (script?.description?.includes("function bash(") !== true)
      throw new Error("Codex does not describe our scripts to the model.");
    const text = JSON.stringify(
      second.input.findLast(({ output }) => output !== undefined)?.output,
    );
    if (!text.includes("works")) throw new Error(`The script of the check gave: ${text}`);
    const unwanted = UNWANTED.filter(
      // The names in the result of the script are in a text in JSON.
      (unwanted) =>
        tools.some(({ name }) => name === unwanted) || text.includes(`"${unwanted}\\\\`),
    );
    if (unwanted.length > 0)
      throw new Error(`Codex still has its own tools: ${unwanted.join(", ")}.`);
  }
}

/** Gives whether the client of Codex heard of the script. */
async function runTurn(codex: ChildProcess, cwd: string): Promise<boolean> {
  const { stdin, stdout, stderr } = codex;
  if (stdin === null || stdout === null) throw new Error("Codex has no input or output.");
  let log = "";
  stderr?.on("data", (chunk: Buffer) => {
    log = (log + chunk.toString("utf8")).slice(-2000);
  });
  stdin.on("error", () => void 0);
  const send = (message: Readonly<Record<string, unknown>>) =>
    stdin.write(`${JSON.stringify(message)}\n`);
  const clientInfo = { name: "codemode-check", version: "1" };
  send({
    id: 1,
    method: "initialize",
    params: { clientInfo, capabilities: { experimentalApi: true } },
  });

  let isShown = false;
  for await (const line of createInterface({ input: stdout })) {
    const message = Value.Parse(Message, JSON.parse(line));
    if (message.error !== undefined)
      throw new Error(`Codex failed: ${JSON.stringify(message.error)}`);
    if (message.id === 1) {
      send({ method: "initialized" });
      send({ id: 2, method: "thread/start", params: { cwd } });
    } else if (message.id === 2) {
      const { thread } = Value.Parse(ThreadStarted, message.result);
      const input = [{ type: "text", text: "Run the script." }];
      send({ id: 3, method: "turn/start", params: { threadId: thread.id, input } });
    } else if (message.method === "item/completed" && Value.Check(Item, message.params)) {
      const { type, status } = message.params.item;
      isShown ||= type === "mcpToolCall" && status === "completed";
    } else if (message.method === "turn/completed") return isShown;
  }
  throw new Error(`Codex ended before the end of its turn. ${log}`);
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () =>
        reject(new Error(`Codex did not end its turn in ${LIMIT_MS / 1000} s.`)),
      );
    }),
  ]);
}
