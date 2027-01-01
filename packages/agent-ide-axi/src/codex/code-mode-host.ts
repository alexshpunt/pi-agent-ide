import { randomUUID } from "node:crypto";
import { setImmediate as soon } from "node:timers/promises";
import {
  type sendUnaryData,
  Server,
  ServerCredentials,
  type ServerUnaryCall,
  type ServerWritableStream,
  type UntypedServiceImplementation,
} from "@grpc/grpc-js";

import type { CallerTool, CallerTools } from "#src/codemode/caller-tools.ts";
import type { ScriptContent, ScriptResult } from "#src/codemode/run-script.ts";
import {
  codeModeService,
  type CompleteToolCallRequest,
  type ContentItem,
  type ExecuteRequest,
  type ExecutionOutcome,
  type Method,
  type ToolDefinition,
  type WaitRequest,
} from "./code-mode-protocol.ts";
import { listenForUser } from "./same-user-server.ts";

/** A longer time makes a timer of Node end at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;
const NS_PER_MS = 1e6;
/** Codex writes this before each error itself. */
const ERROR_HEADING = "Script error:\n";

/** Tools of Codex that scripts have in another way. */
export const REPLACED_TOOLS = ["shell", "exec_command", "write_stdin", "apply_patch", "view_image"];

/** A script of the model in Codex. */
export interface CodexScript {
  /** The call of the model. */
  readonly callId: string;
  /** The scripts of one chat in Codex have the same session. */
  readonly session: string;
  readonly code: string;
  readonly maxOutputTokens?: number | undefined;
  /** The own tools of Codex. */
  readonly callerTools: CallerTools;
}

/** Its abort cancels the script. */
export type RunCodexScript = (script: CodexScript, signal: AbortSignal) => Promise<ScriptResult>;

export interface CodeModeHost {
  /** For the option `--code-mode-host` of Codex. */
  readonly url: string;
  close(): void;
}

/** Runs the scripts of Codex in place of its own host. */
export async function startCodeModeHost(run: RunCodexScript): Promise<CodeModeHost> {
  const grpc = new Server({ "grpc.max_receive_message_length": -1 });
  grpc.addService(codeModeService(), new Sessions(run).methods());
  const injector = grpc.createConnectionInjector(ServerCredentials.createInsecure());
  const listener = await listenForUser((socket) => injector.injectConnection(socket));
  return {
    url: `http://127.0.0.1:${listener.port}`,
    close() {
      listener.close();
      grpc.forceShutdown();
    },
  };
}

type Stream<T> = ServerWritableStream<T, object>;

/** One chat of Codex. */
interface Session {
  readonly id: string;
  readonly events: Stream<object>;
  /** Codex gets the calls of its tools here. */
  tools: Stream<object> | undefined;
  readonly cells: Map<string, Cell>;
  /** The calls of tools that Codex runs. */
  readonly calls: Map<string, (answer: CompleteToolCallRequest) => void>;
  /** Ends an observation early, by the ID of the execution or of the wait. */
  readonly observations: Map<string, () => void>;
}

/** One script. It can go on while the model does something else. */
interface Cell {
  readonly id: string;
  readonly executionId: string;
  readonly cancelled: AbortController;
  /** Never rejects. */
  readonly result: Promise<ScriptResult>;
  calls: number;
}

class Sessions {
  readonly #sessions = new Map<string, Session>();

  constructor(private readonly run: RunCodexScript) {}

  methods(): UntypedServiceImplementation {
    const methods: Record<Method, unknown> = {
      OpenSession: (stream: Stream<object>) => this.#open(stream),
      CloseSession: answer((request: { session_id: string }) => this.#close(request.session_id)),
      SubscribeToToolCalls: (stream: Stream<{ session_id: string }>) => {
        const session = this.#sessions.get(stream.request.session_id);
        if (session === undefined) {
          stream.emit("error", new MissingSessionError());
          return;
        }
        session.tools = stream;
        // Codex waits for the start of the answer, and the first call can come much later.
        stream.sendMetadata(stream.metadata.clone());
      },
      CompleteToolCall: answer((request: CompleteToolCallRequest) =>
        this.#session(request).calls.get(request.invocation_id)?.(request),
      ),
      Execute: (stream: Stream<ExecuteRequest>) => void this.#execute(stream),
      Wait: answer((request: WaitRequest) => this.#wait(request)),
      YieldObservation: answer(
        (request: { session_id: string; execution_id?: string; wait_id?: string }) =>
          this.#yield(request, request.execution_id ?? request.wait_id),
      ),
      CancelWait: answer((request: { session_id: string; wait_id: string }) =>
        this.#yield(request, request.wait_id),
      ),
      Terminate: answer((request: { session_id: string; cell_id: string }) =>
        this.#terminate(request),
      ),
    };
    return methods as UntypedServiceImplementation;
  }

  #open(events: Stream<object>): void {
    const id = randomUUID();
    this.#sessions.set(id, {
      id,
      events,
      tools: undefined,
      cells: new Map(),
      calls: new Map(),
      observations: new Map(),
    });
    events.on("cancelled", () => this.#close(id));
    events.write({ opened: { session_id: id } });
  }

  #close(id: string): void {
    const session = this.#sessions.get(id);
    if (session === undefined) return;
    this.#sessions.delete(id);
    for (const { cancelled } of session.cells.values())
      cancelled.abort(new Error("Codex closed the chat"));
    session.tools?.end();
    session.events.end();
  }

  #session({ session_id: id }: { readonly session_id: string }): Session {
    const session = this.#sessions.get(id);
    if (session === undefined) throw new MissingSessionError();
    return session;
  }

  async #execute(stream: Stream<ExecuteRequest>): Promise<void> {
    const start = performance.now();
    const { request } = stream;
    const session = this.#sessions.get(request.session_id);
    if (session === undefined) {
      // `destroy` would send no status.
      stream.emit("error", new MissingSessionError());
      return;
    }
    const cell = this.#start(session, request);
    stream.write({ started: { execution_id: cell.executionId, cell_id: cell.id } });
    const { yield_time_ms: limit = LONGEST_TIMER_MS } = request;
    const result = await observe(session, cell, request.execution_id, limit);
    stream.write({ outcome: outcome(cell.id, start, result) });
    stream.end();
    if (result !== "yielded") retire(session, cell);
  }

  #start(session: Session, request: ExecuteRequest): Cell {
    const cancelled = new AbortController();
    const script: CodexScript = {
      callId: request.tool_call_id,
      session: session.id,
      code: request.source ?? "",
      maxOutputTokens: request.max_output_tokens,
      callerTools: callerTools(request.enabled_tools ?? [], (tool, input, signal) =>
        callCodex(session, cell, tool, input, signal),
      ),
    };
    const cell: Cell = {
      id: randomUUID(),
      executionId: request.execution_id,
      cancelled,
      calls: 0,
      // The script can call a tool at once, and the call needs this cell.
      result: Promise.resolve()
        .then(() => this.run(script, cancelled.signal))
        .catch((error: unknown) => ({
          content: [{ type: "text", text: (error as Error).message }],
          isError: true,
        })),
    };
    session.cells.set(cell.id, cell);
    return cell;
  }

  async #wait(request: WaitRequest): Promise<object> {
    const start = performance.now();
    const session = this.#session(request);
    const cell = session.cells.get(request.cell_id);
    if (cell === undefined) return { missing_cell: missing(request.cell_id, start) };
    const result = await observe(session, cell, request.wait_id, request.yield_time_ms ?? 0);
    if (result !== "yielded") retire(session, cell);
    return { live_cell: outcome(cell.id, start, result) };
  }

  #yield(session: { readonly session_id: string }, observation = ""): void {
    this.#session(session).observations.get(observation)?.();
  }

  async #terminate(request: { session_id: string; cell_id: string }): Promise<object> {
    const start = performance.now();
    const session = this.#session(request);
    const cell = session.cells.get(request.cell_id);
    if (cell === undefined) return { missing_cell: missing(request.cell_id, start) };
    // The end of a script that is already over is its result.
    const result = await Promise.race([cell.result, soon("terminated" as const)]);
    cell.cancelled.abort(new Error("The script was cancelled"));
    retire(session, cell);
    return { live_cell: outcome(cell.id, start, result) };
  }
}

class MissingSessionError extends Error {
  /** NOT_FOUND. Codex opens a new session then. */
  readonly code = 5;

  constructor() {
    super("The session is not open");
  }
}

function answer<T>(run: (request: T) => object | void | Promise<object>) {
  return async (call: ServerUnaryCall<T, object>, respond: sendUnaryData<object>) => {
    try {
      respond(null, (await run(call.request)) ?? {});
    } catch (error) {
      respond(error as Error);
    }
  };
}

/** Waits for the end of the script, but no longer than the model does. */
async function observe(
  session: Session,
  cell: Cell,
  observation: string,
  limitMs: number,
): Promise<ScriptResult | "yielded"> {
  let timer: NodeJS.Timeout | undefined;
  const yielded = new Promise<"yielded">((resolve) => {
    const end = () => resolve("yielded");
    session.observations.set(observation, end);
    timer = setTimeout(end, Math.min(limitMs, LONGEST_TIMER_MS));
  });
  try {
    return await Promise.race([cell.result, yielded]);
  } finally {
    clearTimeout(timer);
    session.observations.delete(observation);
  }
}

/** Codex got the end of the script, and forgets it now. */
function retire(session: Session, cell: Cell): void {
  if (!session.cells.delete(cell.id) || session.events.writableEnded) return;
  session.events.write({
    cell_closed: {
      execution_id: cell.executionId,
      cell_id: cell.id,
      final_tool_call_sequence: cell.calls,
    },
  });
}

type CallCodex = (tool: ToolDefinition, input: unknown, signal: AbortSignal) => Promise<unknown>;

function callerTools(all: readonly ToolDefinition[], call: CallCodex): CallerTools {
  // The settings that switch these tools off do not count for each agent that Codex starts.
  const definitions = all.filter(({ name }) => !REPLACED_TOOLS.includes(name));
  const named = new Map(definitions.map((tool) => [tool.name, tool]));
  return {
    tools: definitions.map(
      ({
        name,
        description = "",
        input_schema_json: input,
        output_schema_json: output,
      }): CallerTool => ({
        name,
        description,
        inputSchema: schema(input),
        outputSchema: schema(output),
      }),
    ),
    async call(name, input, signal) {
      const tool = named.get(name);
      if (tool === undefined) throw new Error(`Codex has no tool ${name}.`);
      return call(tool, input, signal);
    },
  };
}

function schema(json: Buffer | undefined): Record<string, unknown> | undefined {
  return json === undefined
    ? undefined
    : (JSON.parse(json.toString("utf8")) as Record<string, unknown>);
}

/** Codex runs the tool and answers with `CompleteToolCall`. */
async function callCodex(
  session: Session,
  cell: Cell,
  tool: ToolDefinition,
  input: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const { tools } = session;
  if (tools === undefined) throw new Error("Codex does not take calls of its tools.");
  const id = randomUUID();
  let cancel = () => {};
  const result = new Promise<unknown>((resolve, reject) => {
    cancel = () => {
      if (!session.events.writableEnded)
        session.events.write({ tool_call_cancelled: { invocation_id: id } });
      reject(signal.reason as Error);
    };
    session.calls.set(id, ({ succeeded, failed }) => {
      if (succeeded === undefined) reject(new Error(failed?.message ?? `${tool.name} failed`));
      else resolve(JSON.parse(succeeded.output_json.toString("utf8")));
    });
  });
  signal.addEventListener("abort", cancel, { once: true });
  tools.write({
    session_id: session.id,
    execution_id: cell.executionId,
    cell_id: cell.id,
    invocation_id: id,
    runtime_tool_call_id: id,
    tool_name: tool.tool_name,
    tool_kind: tool.kind,
    input_json: Buffer.from(JSON.stringify(input ?? {})),
    sequence: ++cell.calls,
  });
  try {
    return await result;
  } finally {
    session.calls.delete(id);
    signal.removeEventListener("abort", cancel);
  }
}

function outcome(
  cellId: string,
  start: number,
  result: ScriptResult | "yielded" | "terminated",
): ExecutionOutcome {
  const about = {
    cell_id: cellId,
    code_mode_host_duration_ns: Math.round((performance.now() - start) * NS_PER_MS),
  };
  if (result === "yielded") return { ...about, content_items: [], yielded: {} };
  if (result === "terminated") return { ...about, content_items: [], terminated: {} };
  const { content, isError } = result;
  // The reason is the last text, and Codex wants it apart.
  const reason = isError ? content.findLast((item) => item.type === "text") : undefined;
  if (reason !== undefined)
    return {
      ...about,
      content_items: content.filter((item) => item !== reason).map(contentItem),
      completed: { error_text: reason.text.replace(ERROR_HEADING, "") },
    };
  return { ...about, content_items: content.map(contentItem), completed: {} };
}

function missing(cellId: string, start: number): ExecutionOutcome {
  const text = `No script has the ID ${cellId}. It is over, and you have its result.`;
  return outcome(cellId, start, { content: [{ type: "text", text }], isError: true });
}

function contentItem(item: ScriptContent): ContentItem {
  return item.type === "text"
    ? { text: { text: item.text } }
    : { image: { image_url: `data:${item.mimeType};base64,${item.data}` } };
}
