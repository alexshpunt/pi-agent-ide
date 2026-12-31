import type {
  Host,
  HostContext,
  HostEntry,
  HostEvents,
  HostMessage,
  HostTool,
  HostToolResult,
  HostToolResultChange,
  ToolResult,
} from "agent-ide-host";
import { ideToolTimeoutMs, runWithToolDeadline } from "pi-agent-resource";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";

import { SCRIPT_TOOL } from "./script-tool.ts";

export type NestedCallStatus = "ok" | "error" | "cancelled";

/** A tool call that a script makes, for a program that shows it. */
export interface NestedCall {
  readonly id: string;
  /** The call of `codemode` that runs the script. */
  readonly scriptId: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export interface NestedCallResult {
  readonly status: NestedCallStatus;
  readonly result: ToolResult<unknown>;
}

/** Gets each nested call at its start, while it runs and at its end. */
export interface NestedCallListener {
  started(call: NestedCall): void;
  updated?(call: NestedCall, partial: ToolResult<unknown>): void;
  ended(call: NestedCall, result: NestedCallResult): void;
}

/** A tool that a script calls. */
export interface ScriptTool extends HostTool {
  /** The tool ends its calls itself, so the usual limit does not apply. */
  readonly hasOwnLimit?: boolean;
}

type Handler = (event: never, context: HostContext) => unknown;

export interface ScriptHostOptions {
  readonly cwd: string;
  readonly sessionId: string;
  /** The values of the flags that the user configured. */
  readonly flags?: Readonly<Record<string, boolean>>;
  readonly onError: (error: unknown) => void;
  /** Hears of each new message. It waits in the host until somebody takes it. */
  readonly onMessage?: (message: HostMessage) => void;
}

/**
 * The host of the IDE modules in a program without Pi. Its only model-facing tool is `codemode`,
 * and all tools of the modules are for scripts.
 */
export class ScriptHost implements Host {
  readonly events: HostEvents;
  readonly context: HostContext;
  readonly #handlers = new Map<string, Set<Handler>>();
  readonly #tools = new Map<string, HostTool>();
  readonly #entries: HostEntry[] = [];
  #messages: HostMessage[] = [];

  constructor(private readonly options: ScriptHostOptions) {
    this.events = createEvents(options.onError);
    this.context = {
      cwd: options.cwd,
      sessionManager: {
        getSessionId: () => options.sessionId,
        getBranch: () => this.#entries,
      },
      // This program never sees whether the model waits: it only gets the calls.
      isIdle: () => false,
    };
  }

  on(event: string, handler: Handler): () => void {
    const handlers = this.#handlers.get(event) ?? new Set();
    this.#handlers.set(event, handlers.add(handler));
    return () => handlers.delete(handler);
  }

  registerTool<TParameters extends TSchema, TDetails>(tool: HostTool<TParameters, TDetails>): void {
    this.#tools.set(tool.name, tool);
  }

  getAllTools(): readonly HostTool[] {
    return [...this.#tools.values()];
  }

  getActiveTools(): readonly string[] {
    return [SCRIPT_TOOL];
  }

  /** Keeps the message for the next result, or until the program around the agent takes it. */
  sendMessage(message: HostMessage): void {
    this.#messages.push(message);
    this.options.onMessage?.(message);
  }

  appendEntry(): void {}

  getFlag(name: string): boolean | undefined {
    return this.options.flags?.[name];
  }

  /** The messages that the model did not get yet. */
  get messages(): readonly HostMessage[] {
    return this.#messages;
  }

  takeMessages(): readonly HostMessage[] {
    const messages = this.#messages;
    this.#messages = [];
    return messages;
  }

  /** Puts messages back that did not reach the model. They are older than the ones that wait. */
  returnMessages(messages: readonly HostMessage[]): void {
    this.#messages.unshift(...messages);
  }

  /** Runs the handlers one after another. A handler that fails does not stop the others. */
  async emit(event: string, payload: unknown): Promise<readonly unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.#handlers.get(event) ?? []) {
      try {
        results.push(await handler(payload as never, this.context));
      } catch (error) {
        this.options.onError(error);
      }
    }
    return results;
  }

  /** Runs one tool for a script. A failure is a result with `isError`. */
  async callTool(
    tool: ScriptTool,
    call: NestedCall,
    signal: AbortSignal,
    listener: NestedCallListener | undefined,
  ): Promise<ToolResult<unknown>> {
    listener?.started(call);
    const result = await this.changeResult(
      call.toolName,
      call.id,
      await this.#run(tool, call, signal, listener),
    );
    const status = result.isError !== true ? "ok" : signal.aborted ? "cancelled" : "error";
    listener?.ended(call, { status, result });
    return result;
  }

  async #run(
    tool: ScriptTool,
    call: NestedCall,
    signal: AbortSignal,
    listener: NestedCallListener | undefined,
  ): Promise<ToolResult<unknown>> {
    try {
      checkInput(tool, call.input);
      // A handler of this event can change the input or refuse the call.
      for (const handler of this.#handlers.get("tool_call") ?? [])
        await handler(
          {
            toolName: tool.name,
            toolCallId: call.id,
            parentToolCallId: call.scriptId,
            input: call.input,
          } as never,
          this.context,
        );
      const run = (limited: AbortSignal | undefined): Promise<ToolResult<unknown>> =>
        tool.execute(
          call.id,
          call.input,
          limited,
          (partial) => listener?.updated?.(call, partial),
          this.context,
        );
      const budget = tool.hasOwnLimit === true ? undefined : ideToolTimeoutMs(tool.name);
      if (budget === undefined) return await run(signal);
      return await runWithToolDeadline(
        tool.name,
        targetOf(call.input) ?? this.context.cwd,
        budget,
        signal,
        tool.annotations?.readOnlyHint === false ? "unknown" : undefined,
        run,
      );
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return { content: [{ type: "text", text }], details: undefined, isError: true };
    }
  }

  /** Lets the modules change the result of a call. */
  async changeResult(
    toolName: string,
    toolCallId: string,
    result: ToolResult<unknown>,
  ): Promise<ToolResult<unknown>> {
    let changed = result;
    for (const handler of this.#handlers.get("tool_result") ?? []) {
      const event: HostToolResult = {
        toolName,
        toolCallId,
        isError: false,
        ...changed,
      };
      let change: HostToolResultChange | undefined;
      try {
        change = (await handler(event as never, this.context)) as HostToolResultChange | undefined;
      } catch (error) {
        this.options.onError(error);
      }
      if (change === undefined) continue;
      changed = Object.assign({}, changed, change);
      // The old value does not describe the new content.
      if (change.content !== undefined && change.structuredContent === undefined)
        delete changed.structuredContent;
    }
    return changed;
  }
}

function checkInput(tool: HostTool, input: unknown): void {
  if (Value.Check(tool.parameters, input)) return;
  const problems = Value.Errors(tool.parameters, input)
    .slice(0, 5)
    .map(({ instancePath, message }) => `- ${instancePath || "input"}: ${message}`);
  throw new TypeError(`Invalid input for ${tool.name}:\n${problems.join("\n")}`);
}

function targetOf(input: Readonly<Record<string, unknown>>): string | undefined {
  return typeof input.path === "string" ? input.path : undefined;
}

function createEvents(onError: (error: unknown) => void): HostEvents {
  const channels = new Map<string, Set<(data: unknown) => void>>();
  return {
    emit(channel, data) {
      for (const handler of channels.get(channel) ?? []) {
        try {
          handler(data);
        } catch (error) {
          onError(error);
        }
      }
    },
    on(channel, handler) {
      const handlers = channels.get(channel) ?? new Set();
      channels.set(channel, handlers.add(handler));
      return () => handlers.delete(handler);
    },
  };
}
