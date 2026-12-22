/**
 * A real Pi process against a local stand-in for the Codex Responses service. Pi serializes and
 * sends the actual request, so a test reads exactly what the provider would receive.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { zstdDecompressSync } from "node:zlib";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { piRuntime } from "#capabilities/inventory.ts";
import { runProcess } from "#capabilities/sandbox.ts";
import type { Delivery } from "#src/plugins/pi-agent-ide-media/src/delivery.ts";

const Part = Type.Object({
  type: Type.String(),
  text: Type.Optional(Type.String()),
  image_url: Type.Optional(Type.String()),
  audio_url: Type.Optional(Type.String()),
});
const Item = Type.Object({
  type: Type.Optional(Type.String()),
  call_id: Type.Optional(Type.String()),
  output: Type.Optional(Type.Unknown()),
});
const Request = Type.Object({
  model: Type.String(),
  tools: Type.Optional(
    Type.Array(Type.Object({ type: Type.String(), name: Type.Optional(Type.String()) })),
  ),
  input: Type.Array(Type.Unknown()),
});
export type MediaRequest = Static<typeof Request> & { readonly raw: string };
export type MediaPart = Static<typeof Part>;

/** What the fake service answers with: tool calls, nothing more to do, or an HTTP error. */
export type Reply =
  | { readonly calls: readonly { id: string; name: string; arguments: unknown }[] }
  | { readonly error: { status: number; message: string } }
  | undefined;

export function toolNames(request: MediaRequest): string[] {
  return (request.tools ?? []).flatMap((tool) => tool.name ?? []);
}

/** Content parts of one tool result as sent; a plain string output is one text part. */
export function outputParts(request: MediaRequest, callId: string): MediaPart[] {
  for (const item of request.input) {
    if (!Value.Check(Item, item) || item.call_id !== callId || item.output === undefined) continue;
    if (typeof item.output === "string") return [{ type: "input_text", text: item.output }];
    return Value.Parse(Type.Array(Part), item.output);
  }
  throw new Error(`No output for ${callId} in the request`);
}

export function outputText(request: MediaRequest, callId: string): string {
  return outputParts(request, callId)
    .flatMap((part) => (part.type === "input_text" ? (part.text ?? "") : []))
    .join("\n");
}

export const mediaParts = (parts: readonly MediaPart[]) => ({
  frames: parts.filter((part) => part.type === "input_image"),
  audio: parts.filter((part) => part.type === "input_audio"),
});

export const carriesMedia = (request: MediaRequest): boolean =>
  /data:(audio|image)\/[a-z0-9]+;base64,/.test(request.raw);

export interface FakeCodex {
  readonly requests: MediaRequest[];
  /** Answers for the coming requests, in order. A request without one ends the turn. */
  readonly replies: Reply[];
  readonly server: Server;
  readonly url: string;
}

export async function startFakeCodex(): Promise<FakeCodex> {
  const requests: MediaRequest[] = [];
  const replies: Reply[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      let body = Buffer.concat(chunks);
      if (request.headers["content-encoding"] === "zstd") body = zstdDecompressSync(body);
      const raw = body.toString("utf8");
      requests.push({ ...Value.Parse(Request, JSON.parse(raw)), raw });
      const reply = replies.shift();
      if (reply && "error" in reply) {
        response.writeHead(reply.error.status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: reply.error.message } }));
        return;
      }
      const events: unknown[] = (reply?.calls ?? []).map((call, index) => ({
        type: "response.output_item.done",
        output_index: index,
        item: {
          type: "function_call",
          id: `fc_${call.id}`,
          call_id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      }));
      events.push({
        type: "response.completed",
        response: { id: `response-${requests.length}`, status: "completed", output: [] },
      });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    })().catch((error: unknown) => {
      response.writeHead(400);
      response.end(String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  return { requests, replies, server, url: `http://127.0.0.1:${address.port}` };
}

export const ASTRA = { provider: "openai-codex", modelId: "gpt-6.3-astra" };
/** The same service through a route with no capability entry. */
export const OTHER = { provider: "responses-fixture", modelId: "fixture" };

export async function writeAgentDir(agentDir: string, url: string, retries = 0): Promise<void> {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "synthetic" } };
  const token = `x.${Buffer.from(JSON.stringify(claims)).toString("base64")}.x`;
  const model = {
    reasoning: false,
    input: ["text", "image"],
    // Large, so a test can fill the request size limit without triggering compaction.
    contextWindow: 100_000_000,
    maxTokens: 256,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  await mkdir(agentDir, { recursive: true });
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        [ASTRA.provider]: {
          baseUrl: url,
          apiKey: token,
          api: "openai-codex-responses",
          models: [{ ...model, id: ASTRA.modelId, name: "Astra fixture" }],
        },
        [OTHER.provider]: {
          baseUrl: `${url}/v1`,
          apiKey: "SYNTHETIC_NOT_A_CREDENTIAL",
          api: "openai-responses",
          models: [{ ...model, id: OTHER.modelId, name: "Other route" }],
        },
      },
    }),
  );
  await writeFile(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      transport: "sse",
      defaultTools: ["read", "codemode"],
      retry: { enabled: retries > 0, maxRetries: retries, baseDelayMs: 1 },
      compaction: { keepRecentTokens: 1 },
    }),
  );
}

const RpcLine = Type.Object({
  type: Type.String(),
  id: Type.Optional(Type.String()),
  success: Type.Optional(Type.Boolean()),
  error: Type.Optional(Type.String()),
  data: Type.Optional(Type.Unknown()),
});
type RpcLine = Static<typeof RpcLine>;

export interface PiProcess {
  /** Send one RPC command and, for a prompt, wait until the agent is done with it. */
  command(command: { type: string } & Record<string, unknown>): Promise<unknown>;
  prompt(message: string): Promise<void>;
  /** Everything the process printed, for checks that no media bytes leak into output. */
  output(): string;
  stop(): Promise<void>;
}

export async function startPi(options: {
  cwd: string;
  agentDir: string;
  sessionDir: string;
  model?: { provider: string; modelId: string };
  /** Extra extension paths, loaded before the IDE when `first` is set. */
  extensions?: readonly { path: string; first?: boolean }[];
}): Promise<PiProcess> {
  const runtime = await piRuntime();
  const model = options.model ?? ASTRA;
  const extensions = options.extensions ?? [];
  const child = spawn(
    process.execPath,
    [
      runtime.cli,
      "--approve",
      "--offline",
      "--mode",
      "rpc",
      "--session-dir",
      options.sessionDir,
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--no-mcp",
      ...extensions.flatMap((item) => (item.first ? ["-e", item.path] : [])),
      "-e",
      path.resolve("src/pi-agent-ide.ts"),
      ...extensions.flatMap((item) => (item.first ? [] : ["-e", item.path])),
      "-e",
      "builtin:codemode",
      "--model",
      `${model.provider}/${model.modelId}`,
      "--thinking",
      "off",
      "--pi-agent-ide-no-post-processing",
      "true",
    ],
    {
      cwd: options.cwd,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: options.agentDir,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_AGENT_IDE_TEST_SKIP_GUIDE_GATE: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let output = "";
  let stderr = "";
  const waiting = new Set<(line: RpcLine) => void>();
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
    output += chunk;
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    output += `${line}\n`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (Value.Check(RpcLine, parsed)) for (const listener of waiting) listener(parsed);
  });

  const until = (matches: (line: RpcLine) => boolean): Promise<RpcLine> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => finish(new Error(`Pi did not answer in time\n${stderr}`)),
        60_000,
      );
      const onExit = (): void => finish(new Error(`Pi exited\n${stderr}`));
      const listener = (line: RpcLine): void => {
        if (matches(line)) finish(undefined, line);
      };
      function finish(error?: Error, line?: RpcLine): void {
        clearTimeout(timer);
        waiting.delete(listener);
        child.off("exit", onExit);
        if (line) resolve(line);
        else reject(error);
      }
      waiting.add(listener);
      child.once("exit", onExit);
    });

  let next = 0;
  const command: PiProcess["command"] = async (body) => {
    const id = `command-${++next}`;
    const answered = until((line) => line.type === "response" && line.id === id);
    // An extension command answers when its handler is done and starts no agent run.
    const runsAgent = body.type === "prompt" && !String(body.message).startsWith("/");
    const settled = runsAgent ? until((line) => line.type === "agent_settled") : null;
    // A rejected command never starts the agent; the response check below reports it.
    settled?.catch(() => undefined);
    child.stdin.write(`${JSON.stringify({ ...body, id })}\n`);
    const response = await answered;
    if (!response.success) throw new Error(`${body.type} failed: ${response.error ?? stderr}`);
    await settled;
    return response.data;
  };
  await command({ type: "get_state" });
  return {
    command,
    prompt: async (message) => {
      await command({ type: "prompt", message });
    },
    output: () => output,
    async stop() {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(kill);
    },
  };
}

/** Every byte Pi wrote to disk for its sessions, as one string. */
export async function sessionText(sessionDir: string): Promise<string> {
  const entries = await readdir(sessionDir, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  const contents = await Promise.all(
    files.map((entry) => readFile(path.join(entry.parentPath, entry.name), "utf8")),
  );
  return contents.join("\n");
}

const ToolResultEntry = Type.Object({
  message: Type.Object({
    role: Type.Literal("toolResult"),
    toolCallId: Type.String(),
    details: Type.Unknown(),
  }),
});

/** What a media tool recorded about its delivery in the session file. */
export async function deliveryOf(sessionDir: string, callId: string): Promise<Delivery> {
  for (const line of (await sessionText(sessionDir)).split("\n")) {
    if (!line.includes(callId)) continue;
    const entry: unknown = JSON.parse(line);
    if (Value.Check(ToolResultEntry, entry) && entry.message.toolCallId.startsWith(callId))
      return entry.message.details as Delivery;
  }
  throw new Error(`No tool result for ${callId} in the session`);
}

export async function ffmpeg(args: string[]): Promise<void> {
  const result = await runProcess("ffmpeg", ["-v", "error", "-y", ...args], { timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error(`ffmpeg failed: ${result.stderr}`);
}

/** A short video whose picture changes each second and whose tone has one pitch per second. */
export async function makeVideo(file: string, seconds: number): Promise<void> {
  await ffmpeg([
    "-f",
    "lavfi",
    "-i",
    `testsrc=size=640x360:rate=10:duration=${seconds}`,
    "-f",
    "lavfi",
    "-i",
    `aevalsrc=sin(2*PI*t*(300+100*floor(t))):d=${seconds}`,
    "-pix_fmt",
    "yuv420p",
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    "-shortest",
    file,
  ]);
}
